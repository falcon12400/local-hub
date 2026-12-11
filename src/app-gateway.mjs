// A small, independent ingress process for the mobile/web listener.  It keeps
// accepting requests while the core hub is busy, and turns a stalled core call
// into a retryable response instead of leaving a client socket hanging.
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const jsonError = (res, code, error) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "2", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ error }));
};

export function createAppGateway({ internalPort = 8707, timeoutMs = 5_000, log = () => {} } = {}) {
  return http.createServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${internalPort}` };
    delete headers.connection;
    let finished = false;
    const fail = (error) => {
      if (finished) return;
      finished = true;
      log(`app gateway ${req.method} ${req.url}: ${error}`);
      jsonError(res, 503, "platform-busy-retry");
    };
    const upstream = http.request({ host: "127.0.0.1", port: internalPort, method: req.method, path: req.url, headers, timeout: timeoutMs }, (upstreamRes) => {
      if (finished) { upstreamRes.resume(); return; }
      finished = true;
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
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
