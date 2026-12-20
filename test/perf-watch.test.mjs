import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createPerfWatch } from "../src/perf-watch.mjs";

test("慢請求會記錄端點（數字與編號正規化）並出現在摘要", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-"));
  const perf = createPerfWatch({ logsDir: dir, slowRequestMs: 50 });
  const server = http.createServer((req, res) => { perf.track(req, res, "t"); setTimeout(() => { res.writeHead(200); res.end("ok"); }, 120); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await fetch(`http://127.0.0.1:${port}/app/v1/messages/12345/retry?x=1`).then((r) => r.text());
  await new Promise((r) => setTimeout(r, 30));
  const log = fs.readFileSync(path.join(dir, "perf.log"), "utf8");
  assert.match(log, /慢請求 \d+ ms t GET \/app\/v1\/messages\/:n\/retry → 200/);
  const s = perf.summary();
  assert.equal(s.requests, 1);
  assert.ok(s.max >= 100);
  perf.stop(); server.close();
});

test("事件迴圈被霸占時會記停頓與當時仍在處理的請求", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-"));
  const perf = createPerfWatch({ logsDir: dir, lagThresholdMs: 150 });
  const server = http.createServer((req, res) => { perf.track(req, res, "t"); setTimeout(() => { res.end("x"); }, 600); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const p = fetch(`http://127.0.0.1:${server.address().port}/slow`).then((r) => r.text());
  await new Promise((r) => setTimeout(r, 100));
  const end = Date.now() + 400; while (Date.now() < end); // 霸占 400 ms
  await new Promise((r) => setTimeout(r, 150));
  const log = fs.readFileSync(path.join(dir, "perf.log"), "utf8");
  assert.match(log, /事件迴圈停頓 \d+ ms；停頓期間仍在處理：t GET \/slow/);
  assert.ok(perf.summary().recentEventLoopStalls.length >= 1);
  await p; perf.stop(); server.close();
});

test("CPU 取樣：停頓時把霸占事件迴圈的函式寫進日誌", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-"));
  const perf = createPerfWatch({ logsDir: dir, lagThresholdMs: 150, profileStallMs: 300, profileWindowMs: 1500, profile: true });
  await new Promise((r) => setTimeout(r, 200));
  function 霸占函式() { const end = Date.now() + 600; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
  霸占函式();
  await new Promise((r) => setTimeout(r, 2200));
  const log = fs.readFileSync(path.join(dir, "perf.log"), "utf8");
  perf.stop();
  assert.match(log, /CPU 取樣.*霸占函式/);
});
