// Gate（接待員）：獨立存活的入口轉送程序（docs/proposals/two-tier/CONTRACT.md v0.2）。
// 只轉送：不解析內容、不存資料、不啟動核心。核心的回應（含錯誤）原樣透傳。
// 自己的錯誤才用結構化回應：CORE_UNREACHABLE（503）、CORE_TIMEOUT（504）、PLATFORM_MAINTENANCE（503）。
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAINTENANCE_AFTER_SECONDS = 15;

export function createGate({
  upstreamPort = 8707,
  watchdogPort = null,        // /maint/* 轉給 Watchdog（維修 API）；沒設就回 WATCHDOG_UNAVAILABLE
  headerTimeoutMs = 30_000, // 等核心送出回應標頭的上限（App 在約 15 秒時讓使用者選擇，所以 Gate 不要太早放棄）
  bodyIdleMs = 15_000,      // 回應開始後，資料停住多久就判定卡住並中止連線
  slowMs = 3_000,
  getMaintenance = () => null, // 階段 2：Watchdog 判定；回傳 { maintenance: true } 才發 PLATFORM_MAINTENANCE
  log = () => {},
  accessLog = () => {},   // 每個請求一行 JSON（慢的、失敗的一定記；正常的抽樣），用來分辨延遲發生在哪一段
  slowLogMs = 1000, sampleEvery = 20,
  now = Date.now,
} = {}) {
  const startedAt = new Date(now()).toISOString();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 10_000 });
  const state = { lastOkAt: null, lastResponseMs: 0, consecutiveFailures: 0, firstFailureAt: null };

  const downSeconds = () => {
    if (state.consecutiveFailures === 0) return 0;
    const since = Date.parse(state.lastOkAt ?? startedAt);
    return Math.max(0, Math.round((now() - since) / 1000));
  };
  const upstreamState = () => (state.consecutiveFailures > 0 ? "down" : state.lastResponseMs >= slowMs ? "slow" : "ok");

  const sendJson = (res, code, body, cid, extra = {}) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-correlation-id": cid, ...extra });
    res.end(JSON.stringify(body));
  };
  const failBody = (code, cid, retryAfterSeconds) => ({
    error: "platform-busy-retry", code, downSeconds: downSeconds(), retryAfterSeconds, checkedAt: new Date(now()).toISOString(), correlationId: cid,
  });
  const unreachableCode = () => {
    const m = getMaintenance();
    if (m?.maintenance) return { code: "PLATFORM_MAINTENANCE", phase: "maintenance", source: "watchdog" };
    if (!m && downSeconds() >= MAINTENANCE_AFTER_SECONDS) return { code: "PLATFORM_MAINTENANCE", phase: "maintenance", source: "gate-fallback" };
    return { code: "CORE_UNREACHABLE", phase: "restarting" };
  };

  const health = () => ({
    ok: true, component: "gate", version: "0.1", pid: process.pid, startedAt,
    rssMB: Math.round(process.memoryUsage().rss / 1048576),
    upstream: { state: upstreamState(), lastOkAt: state.lastOkAt, downSeconds: downSeconds() },
  });

  const markOk = (ms) => { state.lastOkAt = new Date(now()).toISOString(); state.lastResponseMs = ms; state.consecutiveFailures = 0; };
  const markFail = () => { state.consecutiveFailures += 1; };

  let seen = 0;
  const server = http.createServer((req, res) => {
    const cid = String(req.headers["x-correlation-id"] || "").slice(0, 64) || crypto.randomUUID();
    const url = String(req.url || "");
    if (req.method === "GET" && url.split("?")[0] === "/gate/health") return sendJson(res, 200, health(), cid);

    const toWatchdog = url.startsWith("/maint/");
    if (toWatchdog && !watchdogPort) return sendJson(res, 503, { code: "WATCHDOG_UNAVAILABLE", checkedAt: new Date(now()).toISOString(), correlationId: cid }, cid);
    const targetPort = toWatchdog ? watchdogPort : upstreamPort;
    const startedMs = now();
    let ttfbMs = null, outcome = null;
    res.on("close", () => {
      const total = now() - startedMs; const n = ++seen;
      const bad = !res.writableFinished || res.statusCode >= 500 || outcome;
      if (bad || total >= slowLogMs || n % sampleEvery === 0) {
        accessLog(JSON.stringify({ t: new Date().toISOString(), cid, m: req.method, p: url.split("?")[0].replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:uuid").replace(/\/\d+(?=\/|$)/g, "/:n").slice(0, 100), s: res.statusCode, coreMs: ttfbMs, totalMs: total, bytes: bytesOut, ok: res.writableFinished, ...(outcome ? { why: outcome } : {}), ...(toWatchdog ? { to: "watchdog" } : {}) }));
      }
    });
    const idempotent = req.method === "GET" || req.method === "HEAD";
    let bytesOut = 0;
    let gotHeaders = false;
    let finished = false;
    let retried = false;

    const headers = { ...req.headers, host: `127.0.0.1:${targetPort}`, "x-correlation-id": cid };
    delete headers.connection;

    const abortAll = (why) => {
      if (finished) return;
      finished = true; outcome = why;
      log(JSON.stringify({ event: "gate-abort", why, method: req.method, url: url.split("?")[0], correlationId: cid, bytesOut, ms: now() - startedMs }));
      res.destroy();
    };

    let current = null;
    res.on("close", () => { if (!res.writableFinished) { current?.destroy(); finished = true; } });
    const attempt = () => {
      const up = http.request({ host: "127.0.0.1", port: targetPort, method: req.method, path: url, headers, agent }, (upRes) => {
        gotHeaders = true;
        if (!toWatchdog) markOk(now() - startedMs);
        if (res.destroyed) { upRes.destroy(); return; }
        ttfbMs = now() - startedMs;
        const outHeaders = { ...upRes.headers, "server-timing": `core;dur=${ttfbMs}` };
        if (!outHeaders["x-correlation-id"]) outHeaders["x-correlation-id"] = cid;
        res.writeHead(upRes.statusCode || 502, outHeaders);
        // 資料停住就視為卡住：中止連線，讓客戶端得到明確的網路錯誤，而不是無限等待
        upRes.setTimeout(bodyIdleMs, () => { abortAll("body-stall"); upRes.destroy(); });
        upRes.on("data", (c) => { bytesOut += c.length; });
        upRes.on("error", () => abortAll("upstream-error-mid-body"));
        upRes.on("aborted", () => abortAll("upstream-aborted-mid-body"));
        upRes.on("end", () => { finished = true; });
        upRes.pipe(res);
      });
      up.setTimeout(headerTimeoutMs, () => { up.destroy(Object.assign(new Error("header timeout"), { code: "GATE_HEADER_TIMEOUT" })); });
      up.on("error", (e) => {
        if (gotHeaders || finished) return abortAll(`upstream-error:${e.code || e.message}`);
        // 重用到已被核心關閉的連線：讀取類請求安全重試一次（寫入類絕不重送）
        if (idempotent && !retried && up.reusedSocket && e.code !== "GATE_HEADER_TIMEOUT") { retried = true; return attempt(); }
        finished = true;
        const timeout = e.code === "GATE_HEADER_TIMEOUT"; outcome = timeout ? "CORE_TIMEOUT" : "CORE_UNREACHABLE";
        if (toWatchdog) return sendJson(res, 503, { code: "WATCHDOG_UNAVAILABLE", checkedAt: new Date(now()).toISOString(), correlationId: cid }, cid);
        if (!timeout) markFail();
        log(JSON.stringify({ event: "gate-fail", code: timeout ? "CORE_TIMEOUT" : "CORE_UNREACHABLE", err: e.code || e.message, method: req.method, url: url.split("?")[0], correlationId: cid, ms: now() - startedMs }));
        if (timeout) return sendJson(res, 504, { ...failBody("CORE_TIMEOUT", cid, 5), phase: "restarting" }, cid, { "retry-after": "5" });
        const c = unreachableCode();
        sendJson(res, 503, { ...failBody(c.code, cid, 5), phase: c.phase, ...(c.source ? { source: c.source } : {}) }, cid, { "retry-after": "5" });
      });
      current = up;
      if (idempotent) up.end(); else req.pipe(up);
    };
    attempt();
  });

  // 不支援 HTTP upgrade（WebSocket）：明確拒絕，不讓連線懸著
  server.on("upgrade", (req, socket) => { socket.end("HTTP/1.1 501 Not Implemented\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); });
  server.on("clientError", (_e, socket) => { try { socket.destroy(); } catch {} });
  server.on("close", () => agent.destroy());
  return { server, health, state, downSeconds };
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  // 預設用測試埠；接正式入口（8706）需要使用者另行同意，並明確設定 GATE_PORT／GATE_UPSTREAM_PORT
  const port = Number(process.env.GATE_PORT || 18706);
  const upstreamPort = Number(process.env.GATE_UPSTREAM_PORT || 18707);
  const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
  const stateFile = path.join(process.env.HUB_DATA || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data"), "watchdog-state.json");
  let cache = { at: 0, v: null };
  // Watchdog 是判定維修的權威；狀態檔超過 10 秒沒更新就當它不可用（回 null → Gate 用 15 秒備援門檻）
  const getMaintenance = () => {
    if (Date.now() - cache.at < 1000) return cache.v;
    let v = null;
    try { const j = JSON.parse(fs.readFileSync(stateFile, "utf8")); if (Date.now() - Date.parse(j.updatedAt) < 10_000) v = { maintenance: Boolean(j.maintenance) }; } catch {}
    cache = { at: Date.now(), v }; return v;
  };
  // 存取日誌（logs/gate.log，超過 5 MB 輪替成 gate.log.1）：慢的、失敗的一定記，正常的抽樣；之後可分辨延遲在手機到 Gate、Gate 到核心還是核心本身
  const logsDir = process.env.HUB_LOGS || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "logs");
  const accessFile = path.join(logsDir, "gate.log"); let writes = 0;
  const accessLog = (line) => {
    try {
      fs.mkdirSync(logsDir, { recursive: true }); fs.appendFileSync(accessFile, line + "\n");
      if (++writes % 200 === 0 && fs.statSync(accessFile).size > 5 * 1024 * 1024) fs.renameSync(accessFile, accessFile + ".1");
    } catch {}
  };
  const gate = createGate({ accessLog, upstreamPort, headerTimeoutMs: Number(process.env.GATE_HEADER_TIMEOUT_MS) || undefined, bodyIdleMs: Number(process.env.GATE_BODY_IDLE_MS) || undefined, watchdogPort: process.env.GATE_WATCHDOG_PORT ? Number(process.env.GATE_WATCHDOG_PORT) : null, getMaintenance, log });
  process.on("uncaughtException", (e) => log(JSON.stringify({ event: "gate-uncaught", err: e.code || e.message })));
  process.on("unhandledRejection", (e) => log(JSON.stringify({ event: "gate-unhandled", err: String(e?.message || e) })));
  gate.server.on("error", (e) => { console.error(`gate error: ${e.message}`); process.exit(1); });
  gate.server.listen(port, "127.0.0.1", () => log(`gate listening on 127.0.0.1:${port} -> ${upstreamPort}`));
}
