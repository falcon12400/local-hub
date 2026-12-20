import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createAppGateway } from "../src/app-gateway.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function request(port, { headers = {}, path = "/app/v1/info" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("app gateway preserves identity headers while proxying to the private app API", async () => {
  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ identity: req.headers["tailscale-user-login"], path: req.url }));
  });
  const corePort = await listen(core);
  const gateway = createAppGateway({ internalPort: corePort });
  const gatewayPort = await listen(gateway);
  try {
    const result = await request(gatewayPort, { headers: { "tailscale-user-login": "user@example.com" } });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { identity: "user@example.com", path: "/app/v1/info" });
  } finally {
    await close(gateway);
    await close(core);
  }
});

test("app gateway returns a retryable 503 when the private app API stalls", async () => {
  const core = http.createServer(() => {});
  const corePort = await listen(core);
  const gateway = createAppGateway({ internalPort: corePort, timeoutMs: 30, slowRouteMs: 500 });
  const gatewayPort = await listen(gateway);
  try {
    const result = await request(gatewayPort);
    assert.equal(result.status, 503);
    assert.equal(result.headers["retry-after"], "2");
    assert.deepEqual(JSON.parse(result.body), { error: "platform-busy-retry" });
  } finally {
    await close(gateway);
    await close(core);
  }
});

test("代選視窗的請求比一般請求多等一些，慢一點也不會被當成失敗", async () => {
  const core = http.createServer((req, res) => setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, path: req.url })); }, 120));
  const corePort = await listen(core);
  const gateway = createAppGateway({ internalPort: corePort, timeoutMs: 30, slowRouteMs: 1000 });
  const gatewayPort = await listen(gateway);
  try {
    const slow = await request(gatewayPort, { path: "/app/v1/conversations/claude%3Ax/dialog/confirm" });
    assert.equal(slow.status, 200, slow.body);
    const normal = await request(gatewayPort, { path: "/app/v1/conversations" });
    assert.equal(normal.status, 503);
  } finally {
    await close(gateway);
    await close(core);
  }
});
