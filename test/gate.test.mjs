import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createGate } from "../src/gate.mjs";

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const close = (server) => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
const get = (port, path, opts = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path, method: opts.method || "GET", headers: opts.headers, agent: false }, (res) => {
    const chunks = []; res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    res.on("error", reject); res.on("aborted", () => reject(Object.assign(new Error("aborted"), { code: "ABORTED", status: res.statusCode })));
  });
  req.on("error", reject); if (opts.body) req.write(opts.body); req.end();
});
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

async function setup(handler, gateOpts = {}) {
  const core = http.createServer(handler);
  const corePort = await listen(core);
  const logs = [];
  const gate = createGate({ upstreamPort: corePort, log: (m) => logs.push(m), ...gateOpts });
  const gatePort = await listen(gate.server);
  return { core, gate, corePort, gatePort, logs, done: async () => { await close(gate.server); await close(core); } };
}

test("透明轉送：狀態碼、標頭、本文原樣，核心錯誤原文不被改寫，並附 correlation id", async () => {
  const t = await setup((req, res) => {
    if (req.url === "/err") { res.writeHead(418, { "content-type": "application/json" }); return res.end('{"error":"原文錯誤 不可截短"}'); }
    res.writeHead(200, { "x-seen-login": String(req.headers["tailscale-user-login"]), "x-seen-host": req.headers.host }); res.end("hello");
  });
  const a = await get(t.gatePort, "/x", { headers: { "tailscale-user-login": "me@example.com" } });
  assert.equal(a.status, 200); assert.equal(a.body, "hello");
  assert.equal(a.headers["x-seen-login"], "me@example.com");
  assert.equal(a.headers["x-seen-host"], `127.0.0.1:${t.corePort}`);
  assert.ok(a.headers["x-correlation-id"]);
  const b = await get(t.gatePort, "/err", { headers: { "x-correlation-id": "abc-1" } });
  assert.equal(b.status, 418); assert.equal(b.body, '{"error":"原文錯誤 不可截短"}'); assert.equal(b.headers["x-correlation-id"], "abc-1");
  await t.done();
});

test("/gate/health 由 Gate 自己回答，不轉給核心", async () => {
  let hit = 0; const t = await setup((req, res) => { hit++; res.end("x"); });
  const r = await get(t.gatePort, "/gate/health");
  const j = JSON.parse(r.body);
  assert.equal(j.ok, true); assert.equal(j.component, "gate"); assert.equal(j.upstream.state, "ok"); assert.equal(hit, 0);
  await t.done();
});

test("核心拒絕連線：503 CORE_UNREACHABLE，並帶完整欄位；15 秒後備援升格為 PLATFORM_MAINTENANCE", async () => {
  let clock = 1_000_000;
  const port = await freePort();
  const gate = createGate({ upstreamPort: port, now: () => clock, log: () => {} });
  const gp = await listen(gate.server);
  const r = await get(gp, "/app/v1/info");
  assert.equal(r.status, 503);
  const j = JSON.parse(r.body);
  assert.equal(j.code, "CORE_UNREACHABLE"); assert.equal(j.error, "platform-busy-retry"); assert.ok(j.correlationId); assert.ok(j.checkedAt); assert.equal(typeof j.retryAfterSeconds, "number");
  clock += 20_000;
  const r2 = await get(gp, "/app/v1/info");
  const j2 = JSON.parse(r2.body);
  assert.equal(j2.code, "PLATFORM_MAINTENANCE"); assert.equal(j2.source, "gate-fallback"); assert.ok(j2.downSeconds >= 15);
  assert.equal(JSON.parse((await get(gp, "/gate/health")).body).upstream.state, "down");
  await close(gate.server);
});

test("Watchdog 判定維修時才發 PLATFORM_MAINTENANCE（source=watchdog）；Watchdog 說不維修就不升格", async () => {
  const port = await freePort(); let m = { maintenance: true };
  const gate = createGate({ upstreamPort: port, getMaintenance: () => m, log: () => {} });
  const gp = await listen(gate.server);
  assert.equal(JSON.parse((await get(gp, "/x")).body).source, "watchdog");
  m = { maintenance: false };
  assert.equal(JSON.parse((await get(gp, "/x")).body).code, "CORE_UNREACHABLE");
  await close(gate.server);
});

test("核心一直不送標頭：504 CORE_TIMEOUT", async () => {
  const t = await setup(() => {}, { headerTimeoutMs: 200 });
  const r = await get(t.gatePort, "/hang");
  assert.equal(r.status, 504); assert.equal(JSON.parse(r.body).code, "CORE_TIMEOUT");
  await t.done();
});

test("回應傳到一半卡住：Gate 中止連線（客戶端得到明確錯誤、不無限等），並記錄 correlation id", async () => {
  const t = await setup((req, res) => { res.writeHead(200, { "content-length": 1000 }); res.write("x".repeat(100)); }, { bodyIdleMs: 200 });
  const started = Date.now();
  await assert.rejects(get(t.gatePort, "/stall", { headers: { "x-correlation-id": "cid-stall" } }), (e) => ["ABORTED", "ECONNRESET"].includes(e.code));
  assert.ok(Date.now() - started < 3000);
  assert.ok(t.logs.some((l) => l.includes("gate-abort") && l.includes("cid-stall") && l.includes("body-stall")));
  await t.done();
});

test("客戶端中途斷線：上游連線被關掉", async () => {
  let upstreamClosed = false;
  const t = await setup((req, res) => { res.writeHead(200); res.write("start"); req.on("close", () => { upstreamClosed = true; }); res.on("close", () => { upstreamClosed = true; }); });
  await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: t.gatePort, path: "/stream", agent: false }, (res) => { res.once("data", () => { req.destroy(); resolve(); }); });
    req.on("error", () => {}); req.end();
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(upstreamClosed, true);
  await t.done();
});

test("Range 與大回應原樣串流（不整包進記憶體的行為：分塊送出、標頭保留）", async () => {
  const t = await setup((req, res) => {
    res.writeHead(206, { "content-range": "bytes 0-2999999/9999999", "accept-ranges": "bytes", etag: '"v1"', "content-length": 3_000_000 });
    let n = 0; const chunk = Buffer.alloc(100_000, 97);
    const pump = () => { while (n < 30) { n++; if (!res.write(chunk)) return res.once("drain", pump); } res.end(); }; pump();
  });
  const r = await get(t.gatePort, "/file", { headers: { range: "bytes=0-2999999" } });
  assert.equal(r.status, 206); assert.equal(r.headers["content-range"], "bytes 0-2999999/9999999"); assert.equal(r.headers.etag, '"v1"'); assert.equal(r.body.length, 3_000_000);
  await t.done();
});

test("POST 本文原樣轉送；核心重啟後（舊連線已失效）讀取類請求自動重試一次成功", async () => {
  const t = await setup((req, res) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => { res.writeHead(200); res.end(`${req.method}:${Buffer.concat(c).toString()}`); }); });
  assert.equal((await get(t.gatePort, "/w", { method: "POST", body: "payload" })).body, "POST:payload");
  await get(t.gatePort, "/warm"); // 讓 Gate 與核心之間有可重用的連線
  const port = t.corePort;
  t.core.closeAllConnections(); await new Promise((r) => t.core.close(r));
  const core2 = http.createServer((req, res) => res.end("again")); await new Promise((r) => core2.listen(port, "127.0.0.1", r));
  const r = await get(t.gatePort, "/after-restart");
  assert.equal(r.status, 200); assert.equal(r.body, "again");
  await close(t.gate.server); await close(core2);
});

test("寫入類請求在連線失敗時不重送（只回 503）", async () => {
  let hits = 0;
  const t = await setup((req, res) => { hits++; res.destroy(); });
  const r = await get(t.gatePort, "/w", { method: "POST", body: "once" });
  assert.equal(r.status, 503); assert.equal(hits, 1);
  await t.done();
});

test("不支援 upgrade：明確回 501，不讓連線懸著", async () => {
  const t = await setup((req, res) => res.end("x"));
  const out = await new Promise((resolve) => {
    const s = net.connect(t.gatePort, "127.0.0.1", () => s.write("GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
    let buf = ""; s.on("data", (d) => { buf += d; }); s.on("close", () => resolve(buf));
  });
  assert.match(out, /501 Not Implemented/);
  await t.done();
});

test("曾經成功過之後核心停：downSeconds 以最後成功時間計算（不是 NaN），15 秒後備援升格", async () => {
  let clock = 5_000_000;
  const core = http.createServer((q, r) => r.end("ok")); const cp = await listen(core);
  const gate = createGate({ upstreamPort: cp, now: () => clock, log: () => {} }); const gp = await listen(gate.server);
  assert.equal((await get(gp, "/x")).status, 200);
  await close(core); clock += 3000;
  const a = JSON.parse((await get(gp, "/x")).body); assert.equal(a.code, "CORE_UNREACHABLE"); assert.equal(a.downSeconds, 3);
  clock += 20_000;
  const b = JSON.parse((await get(gp, "/x")).body); assert.equal(b.code, "PLATFORM_MAINTENANCE"); assert.equal(b.source, "gate-fallback"); assert.ok(Number.isFinite(b.downSeconds) && b.downSeconds >= 15);
  await close(gate.server);
});

test("Gate 記錄每個請求的核心耗時與總耗時（失敗與慢的一定記），並回 Server-Timing", async () => {
  const lines = []; let clock = 0;
  const t = await setup((req, res) => { setTimeout(() => res.end("x"), 60); }, { accessLog: (l) => lines.push(JSON.parse(l)), slowLogMs: 30, now: () => (clock += 1) && Date.now() });
  const r = await get(t.gatePort, "/app/v1/conversations/123/messages");
  assert.match(r.headers["server-timing"], /^core;dur=\d+/);
  await new Promise((x) => setTimeout(x, 50));
  const l = lines.find((x) => x.p === "/app/v1/conversations/:n/messages");
  assert.ok(l && l.coreMs >= 50 && l.totalMs >= l.coreMs && l.s === 200 && l.ok === true);
  await t.done();
});
