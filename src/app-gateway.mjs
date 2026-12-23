// A small, independent ingress process for the mobile/web listener.  It keeps
// accepting requests while the core hub is busy, and turns a stalled core call
// into a retryable response instead of leaving a client socket hanging.
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const jsonError = (res, code, error) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "2", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ error }));
};

// 代選授權視窗要先 attach 對話讀畫面（2～4 秒，平台卡頓時更久），按下去之後才回應；5 秒就放棄會讓「已按成功」顯示成失敗，
// 使用者再按第二次時對話已經往下走（2026-12-18 使用者 #3638）。這類請求多等一些。
const SLOW_ROUTE = /^\/app\/v1\/conversations\/[^/?]+\/dialog(\/confirm)?(\?|$)/;
export const SLOW_ROUTE_MS = 25_000;

// 平台忙時回上一份資料（docs/DISK-BUSY-DESIGN.md 規則 5、第 3 步）
// - 只快取白名單路徑的 GET、只存 200 JSON；/sync 依游標語意不能重播，照舊回 503。
// - 快取鍵含身分（Authorization＋Tailscale 使用者）：只把資料還給同一個身分；核心回 401／403 就清掉該身分的快取。
// - 只有核心「忙」時（剛逾時過、還沒恢復）才直接給舊資料，並在背景替同一路徑放一個請求去核心更新；平常一律照常轉送。
const STALE_ROUTE = /^\/app\/v1\/(conversations|projects|notifications|quota)(\?|$)|^\/app\/v1\/conversations\/[^/?]+\/messages(\?|$)/;
export const STALE_MAX_AGE_MS = 10 * 60_000;
const STALE_MAX_BYTES = 4 * 1024 * 1024;
const BUSY_HOLD_MS = 10_000;

export function createAppGateway({ internalPort = 8707, timeoutMs = 5_000, slowRouteMs = SLOW_ROUTE_MS, log = () => {}, now = () => Date.now() } = {}) {
  const cache = new Map(); // key → { at, status, headers, body, who }
  const refreshing = new Set();
  let busySince = 0; // 最近一次核心逾時的時間；成功回應就清掉
  const whoOf = (req) => crypto.createHash("sha256").update(`${req.headers.authorization || ""}|${req.headers["tailscale-user-login"] || ""}`).digest("hex").slice(0, 32);
  const cacheable = (req) => req.method === "GET" && Boolean(req.headers.authorization) && STALE_ROUTE.test(req.url);
  const coreBusy = () => busySince && now() - busySince < BUSY_HOLD_MS;
  function prune() { const t = now(); for (const [k, v] of cache) if (t - v.at > STALE_MAX_AGE_MS) cache.delete(k); }
  function serveStale(res, hit) {
    const headers = { ...hit.headers, "x-stale": "1", "x-stale-age-ms": String(now() - hit.at), "x-stale-at": new Date(hit.at).toISOString(), "cache-control": "no-store" };
    delete headers["content-length"]; delete headers.connection; delete headers["transfer-encoding"];
    res.writeHead(200, headers); res.end(hit.body);
  }
  function remember(key, who, upstreamRes, body) {
    const type = String(upstreamRes.headers["content-type"] || "");
    if (upstreamRes.statusCode !== 200 || !/json/i.test(type) || body.length > STALE_MAX_BYTES) return;
    cache.set(key, { at: now(), headers: { "content-type": type }, body, who });
    if (cache.size > 500) prune();
  }
  function forget(who) { for (const [k, v] of cache) if (v.who === who) cache.delete(k); }
  // 背景替一個路徑去核心更新（同一路徑同時只放一個）
  function refresh(req, key, who, headers) {
    if (refreshing.has(key)) return;
    refreshing.add(key);
    const up = http.request({ host: "127.0.0.1", port: internalPort, method: "GET", path: req.url, headers, timeout: 60_000 }, (r) => {
      const chunks = []; r.on("data", (c) => chunks.push(c));
      r.on("end", () => { refreshing.delete(key); busySince = 0; if (r.statusCode === 401 || r.statusCode === 403) forget(who); else remember(key, who, r, Buffer.concat(chunks)); });
      r.on("error", () => refreshing.delete(key));
    });
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => refreshing.delete(key));
    up.end();
  }
  return http.createServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${internalPort}` };
    delete headers.connection;
    const canCache = cacheable(req);
    const who = canCache ? whoOf(req) : null, key = canCache ? `${who} ${req.url}` : null;
    const hit = canCache ? cache.get(key) : null;
    const fresh = hit && now() - hit.at <= STALE_MAX_AGE_MS ? hit : null;
    if (fresh && coreBusy()) { serveStale(res, fresh); refresh(req, key, who, headers); log(`app gateway ${req.url}: 平台忙，回 ${Math.round((now() - fresh.at) / 1000)} 秒前的資料`); return; }
    let finished = false;
    const fail = (error) => {
      if (finished) return;
      finished = true;
      if (error === "core timeout") busySince = now();
      if (fresh) { serveStale(res, fresh); refresh(req, key, who, headers); log(`app gateway ${req.method} ${req.url}: ${error}，回 ${Math.round((now() - fresh.at) / 1000)} 秒前的資料`); return; }
      log(`app gateway ${req.method} ${req.url}: ${error}`);
      jsonError(res, 503, "platform-busy-retry");
    };
    const upstream = http.request({ host: "127.0.0.1", port: internalPort, method: req.method, path: req.url, headers, timeout: SLOW_ROUTE.test(req.url) ? Math.max(timeoutMs, slowRouteMs) : timeoutMs }, (upstreamRes) => {
      if (finished) {
        // 已經回了舊資料：把這次的結果收進快取，下一次就是新的
        if (canCache) { const chunks = []; upstreamRes.on("data", (c) => chunks.push(c)); upstreamRes.on("end", () => { busySince = 0; remember(key, who, upstreamRes, Buffer.concat(chunks)); }); }
        else upstreamRes.resume();
        return;
      }
      finished = true; busySince = 0;
      if (canCache && (upstreamRes.statusCode === 401 || upstreamRes.statusCode === 403)) forget(who);
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      if (canCache && upstreamRes.statusCode === 200) { const chunks = []; upstreamRes.on("data", (c) => chunks.push(c)); upstreamRes.on("end", () => remember(key, who, upstreamRes, Buffer.concat(chunks))); }
      upstreamRes.pipe(res);
    });
    upstream.on("timeout", () => { upstream.destroy(new Error("core timeout")); fail("core timeout"); });
    upstream.on("error", (error) => fail(error.code || error.message));
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const port = Number(process.env.APP_GATEWAY_PORT || 8706);
  const internalPort = Number(process.env.APP_INTERNAL_PORT || 8707);
  const timeoutMs = Math.max(1_000, Number(process.env.APP_GATEWAY_TIMEOUT_MS || 5_000));
  const server = createAppGateway({ internalPort, timeoutMs, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
  server.on("error", (error) => { console.error(`[${new Date().toISOString()}] app gateway error: ${error.message}`); process.exitCode = 1; });
  server.listen(port, "127.0.0.1", () => console.log(`[${new Date().toISOString()}] app gateway listening on 127.0.0.1:${port} -> ${internalPort}`));
  const parentPid = Number(process.env.APP_GATEWAY_PARENT_PID || 0);
  if (parentPid > 0) {
    const watchParent = setInterval(() => {
      try { process.kill(parentPid, 0); } catch { server.close(() => process.exit(0)); }
    }, 1_000);
    watchParent.unref();
  }
}
