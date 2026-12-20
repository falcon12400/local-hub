import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createWatchdog } from "../src/watchdog.mjs";
import { createGate } from "../src/gate.mjs";

const mk = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-")); return { dataDir: dir, logsDir: dir }; };
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const call = (port, p, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path: p, method, headers, agent: false }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve({ status: res.statusCode, json: b ? JSON.parse(b) : null })); });
  req.on("error", reject); req.end();
});

function fakeFetch(map) { return async (url) => { const v = map[url]; if (v === "down") throw new Error("ECONNREFUSED"); return { ok: true, json: async () => v }; }; }

test("核心持續無回應 15 秒才判定維修；恢復後解除；狀態檔給 Gate 讀", async () => {
  const d = mk(); let clock = 1_000_000; const map = { core: { ok: true }, gate: { ok: true, rssMB: 60 } };
  const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", now: () => clock, fetchImpl: async (u) => fakeFetch(map)(u) });
  await wd.tick(); assert.equal(wd.status().core.state, "ok"); assert.equal(wd.status().maintenance, false);
  map.core = "down"; await wd.tick(); clock += 10_000; await wd.tick();
  assert.equal(wd.status().core.state, "down"); assert.equal(wd.status().maintenance, false);
  clock += 6_000; await wd.tick(); assert.equal(wd.status().maintenance, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.dataDir, "watchdog-state.json"), "utf8")).maintenance, true);
  map.core = { ok: true }; await wd.tick(); assert.equal(wd.status().maintenance, false);
  const log = fs.readFileSync(path.join(d.logsDir, "watchdog.log"), "utf8");
  assert.match(log, /判定維修中/); assert.match(log, /核心恢復/);
});

test("狀態改變才寫日誌，不每次探測都寫", async () => {
  const d = mk(); const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", fetchImpl: fakeFetch({ core: { ok: true }, gate: { ok: true } }) });
  for (let i = 0; i < 5; i++) await wd.tick();
  const f = path.join(d.logsDir, "watchdog.log");
  assert.equal(fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).length : 0, 0);
});

test("維修 API：身分不在允許名單 403；狀態掃描唯讀；叫醒需 X-Requested-With、有冷卻、已在執行不重複叫醒", async () => {
  const d = mk();
  fs.writeFileSync(path.join(d.dataDir, "app-config.json"), JSON.stringify({ allowedLogins: ["Me@Example.com"] }));
  fs.writeFileSync(path.join(d.dataDir, "conversations.json"), JSON.stringify({ conversations: { 本機整合平台: { cwd: "C:\\x", jobSessionId: "job-1", sessionId: "s-1", pid: "" } } }));
  const launched = [];
  const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", fetchImpl: fakeFetch({ core: { ok: true }, gate: { ok: true } }), isPidAlive: () => false,
    spawnRescue: async (a) => { launched.push(a); return { code: 0, out: "backgrounded" }; } });
  await wd.tick(); // 核心健康時產生 manifest
  const port = await listen(wd.server);
  assert.equal((await call(port, "/maint/status")).status, 403);
  assert.equal((await call(port, "/maint/status", { headers: { "tailscale-user-login": "other@x.com" } })).status, 403);
  const ok = { "tailscale-user-login": "me@example.com" };
  const s = await call(port, "/maint/status", { headers: ok });
  assert.equal(s.status, 200); assert.equal(s.json.repairer.autoWake, false); assert.equal(s.json.core.state, "ok");
  assert.equal((await call(port, "/maint/wake-repairer", { method: "POST", headers: ok })).status, 403);
  const w = await call(port, "/maint/wake-repairer", { method: "POST", headers: { ...ok, "x-requested-with": "local-hub" } });
  assert.equal(w.status, 200); assert.equal(launched.length, 1); assert.equal(launched[0].resumeId, "job-1"); assert.equal(launched[0].cwd, "C:\\x");
  const again = await call(port, "/maint/wake-repairer", { method: "POST", headers: { ...ok, "x-requested-with": "local-hub" } });
  assert.equal(again.status, 429); assert.equal(again.json.code, "COOLDOWN"); assert.equal(launched.length, 1);
  wd.server.close();
});

test("修復對話已在執行時不叫醒（避免 claude 另開副本）；沒有 manifest 時不放行", async () => {
  const d = mk();
  fs.writeFileSync(path.join(d.dataDir, "app-config.json"), JSON.stringify({ allowedLogins: ["me@example.com"] }));
  const wd0 = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", fetchImpl: fakeFetch({ core: { ok: true }, gate: { ok: true } }), spawnRescue: async () => ({ code: 0, out: "" }) });
  assert.equal((await wd0.wakeRepairer()).code, "NO_MANIFEST");
  fs.writeFileSync(path.join(d.dataDir, "conversations.json"), JSON.stringify({ conversations: { 本機整合平台: { cwd: "C:\\x", jobSessionId: "job-1", pid: "4242" } } }));
  let spawned = 0;
  const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", fetchImpl: fakeFetch({ core: { ok: true }, gate: { ok: true } }), isPidAlive: () => true, spawnRescue: async () => { spawned++; return { code: 0, out: "" }; } });
  await wd.tick();
  const r = await wd.wakeRepairer(); assert.equal(r.code, "ALREADY_RUNNING"); assert.equal(spawned, 0);
});

test("Gate 轉送 /maint/*：身分標頭原樣帶給 Watchdog；Watchdog 沒設就回 WATCHDOG_UNAVAILABLE，且不影響核心狀態", async () => {
  const d = mk();
  fs.writeFileSync(path.join(d.dataDir, "app-config.json"), JSON.stringify({ allowedLogins: ["me@example.com"] }));
  const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", fetchImpl: fakeFetch({ core: { ok: true }, gate: { ok: true } }) });
  const wdPort = await listen(wd.server);
  const core = http.createServer((q, r) => r.end("core")); const corePort = await listen(core);
  const gate = createGate({ upstreamPort: corePort, watchdogPort: wdPort, log: () => {} }); const gp = await listen(gate.server);
  const r = await call(gp, "/maint/status", { headers: { "tailscale-user-login": "me@example.com" } });
  assert.equal(r.status, 200); assert.ok(r.json.core);
  const gate2 = createGate({ upstreamPort: corePort, log: () => {} }); const gp2 = await listen(gate2.server);
  const r2 = await call(gp2, "/maint/status"); assert.equal(r2.status, 503); assert.equal(r2.json.code, "WATCHDOG_UNAVAILABLE");
  assert.equal(gate2.health().upstream.state, "ok");
  for (const s of [gate.server, gate2.server, core, wd.server]) { s.closeAllConnections?.(); s.close(); }
});

test("只是逾時（記憶體不足、換頁）不判維修：算忙碌；完全沒回應超過 120 秒才判維修；連線被拒絕 15 秒判維修", async () => {
  const d = mk(); let clock = 1_000_000; let mode = "ok"; let free = 800;
  const fetchImpl = async () => {
    if (mode === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    if (mode === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const wd = createWatchdog({ ...d, coreHealthUrl: "core", gateHealthUrl: "gate", now: () => clock, fetchImpl, freeMemoryMB: () => free });
  await wd.tick();
  mode = "timeout";
  for (let i = 0; i < 20; i++) { clock += 3000; await wd.tick(); } // 60 秒全逾時
  let s = wd.status();
  assert.equal(s.core.state, "unresponsive"); assert.equal(s.maintenance, false); assert.equal(s.busy.busy, true); assert.equal(s.busy.lowMemory, true);
  clock += 70_000; await wd.tick(); assert.equal(wd.status().maintenance, true); // 超過 120 秒
  mode = "ok"; await wd.tick(); assert.equal(wd.status().maintenance, false);
  mode = "refused"; await wd.tick(); clock += 16_000; await wd.tick();
  assert.equal(wd.status().core.state, "down"); assert.equal(wd.status().maintenance, true);
});
