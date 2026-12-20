#!/usr/bin/env node
// 階段 5：兩段式總演練。全部用「假核心」＋獨立的 Gate／Watchdog 程序（測試埠、暫存資料夾），完全不碰正式平台與正式設定。
// 用法：node scripts/drill-two-tier.mjs   （約 1～2 分鐘）。結果寫到 stdout，失敗時結束碼 1。
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = { core: 18727, gate: 18726, wd: 18729 };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "drill-")); const logsDir = path.join(dataDir, "logs"); fs.mkdirSync(logsDir);
const LOGIN = "drill@example.com";
fs.writeFileSync(path.join(dataDir, "app-config.json"), JSON.stringify({ allowedLogins: [LOGIN] }));
fs.writeFileSync(path.join(dataDir, "conversations.json"), JSON.stringify({ conversations: { 本機整合平台: { cwd: dataDir, jobSessionId: "drill-job", pid: "" } } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (id, name, ok, detail = "") => { results.push({ id, name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}${detail ? "  " + detail : ""}`); };

// ---- 假核心：mode = ok | stall-headers | stall-body | err ----
let mode = "ok"; let coreServer = null;
function startCore() {
  coreServer = http.createServer((req, res) => {
    if (req.url.startsWith("/api/health")) { if (mode === "stall-headers") return; res.writeHead(200, { "content-type": "application/json" }); return res.end('{"ok":true}'); }
    if (mode === "stall-headers") return;
    if (mode === "stall-body") { res.writeHead(200, { "content-length": 1000 }); res.write("x".repeat(50)); return; }
    if (mode === "err") { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "原文：mediaresolve request media exceeds limit 25165824" })); }
    res.writeHead(200, { "content-type": "text/plain" }); res.end("core-ok");
  });
  return new Promise((r) => coreServer.listen(P.core, "127.0.0.1", r));
}
const stopCore = () => new Promise((r) => { coreServer.closeAllConnections?.(); coreServer.close(() => r()); });

const procs = {};
function startGate() { procs.gate = spawn(process.execPath, [path.join(root, "src/gate.mjs")], { env: { ...process.env, GATE_PORT: P.gate, GATE_UPSTREAM_PORT: P.core, GATE_WATCHDOG_PORT: P.wd, HUB_DATA: dataDir, GATE_HEADER_TIMEOUT_MS: "4000", GATE_BODY_IDLE_MS: "2000" }, stdio: "ignore", windowsHide: true }); }
function startWd() { procs.wd = spawn(process.execPath, [path.join(root, "src/watchdog.mjs")], { env: { ...process.env, WATCHDOG_PORT: P.wd, HUB_DATA: dataDir, HUB_LOGS: logsDir, WATCHDOG_CORE_URL: `http://127.0.0.1:${P.core}/api/health`, WATCHDOG_GATE_URL: `http://127.0.0.1:${P.gate}/gate/health`, WATCHDOG_INTERVAL_MS: "1000" }, stdio: "ignore", windowsHide: true }); }
const kill = (k) => { try { procs[k]?.kill(); } catch {} procs[k] = null; };

function call(port, p, { method = "GET", headers = {}, timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers, agent: false, timeout }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: res.statusCode, body: b, json: j, headers: res.headers, ms: Date.now() - t0 }); });
      res.on("aborted", () => resolve({ status: res.statusCode, aborted: true, ms: Date.now() - t0 })); res.on("error", () => resolve({ status: res.statusCode, aborted: true, ms: Date.now() - t0 }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ timeout: true, ms: Date.now() - t0 }); });
    req.on("error", (e) => resolve({ error: e.code || e.message, ms: Date.now() - t0 }));
    req.end();
  });
}
const maint = (h = {}) => call(P.gate, "/maint/status", { headers: { "tailscale-user-login": LOGIN, ...h } });
async function waitFor(fn, ms = 30000, step = 500) { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(step); } return null; }

try {
  await startCore(); startGate(); startWd();
  await waitFor(async () => (await call(P.gate, "/gate/health")).status === 200);
  await waitFor(async () => (await maint()).json?.core?.state === "ok", 15000);

  // S0 正常
  let r = await call(P.gate, "/x"); check("S0", "正常：Gate 轉送核心", r.status === 200 && r.body === "core-ok" && !!r.headers["x-correlation-id"]);
  r = await call(P.gate, "/x", { headers: { "x-correlation-id": "drill-1" } }); check("S0b", "追蹤編號原樣帶回", r.headers["x-correlation-id"] === "drill-1");
  const rss = (await call(P.gate, "/gate/health")).json?.rssMB; check("S0c", "Gate 記憶體 ≤ 80 MB", rss <= 80, `rss=${rss}MB`);

  // S1 核心錯誤原文不截短
  mode = "err"; r = await call(P.gate, "/x"); check("S1", "核心 500 錯誤原文完整透傳", r.status === 500 && r.body.includes("25165824")); mode = "ok";

  // S2 核心停（拒絕連線）
  await stopCore();
  r = await call(P.gate, "/x"); check("S2a", "核心停：立刻 503 CORE_UNREACHABLE 且欄位齊全", r.status === 503 && r.json?.code === "CORE_UNREACHABLE" && r.json?.error === "platform-busy-retry" && !!r.json?.correlationId && r.ms < 2000, `${r.ms}ms`);
  const w = await waitFor(async () => (await maint()).json?.maintenance === true, 30000, 1000);
  check("S2b", "核心停 ≥15 秒：值班員判維修", !!w);
  r = await waitFor(async () => { const x = await call(P.gate, "/x"); return x.json?.code === "PLATFORM_MAINTENANCE" ? x : null; }, 6000, 500) || await call(P.gate, "/x");
  check("S2c", "維修中 Gate 回 PLATFORM_MAINTENANCE（source=watchdog）", r.json?.code === "PLATFORM_MAINTENANCE" && r.json?.source === "watchdog");

  // S3 核心重啟 → 恢復
  await startCore();
  const rec = await waitFor(async () => (await maint()).json?.maintenance === false && (await call(P.gate, "/x")).status === 200, 20000, 1000);
  check("S3", "核心重啟：自動恢復、維修解除", !!rec);

  // S4 核心卡住（不送標頭）：忙碌而非維修
  mode = "stall-headers"; r = await call(P.gate, "/x", { timeout: 15000 });
  check("S4a", "核心卡住：Gate 於逾時內回 504 CORE_TIMEOUT", r.status === 504 && r.json?.code === "CORE_TIMEOUT" && r.ms < 8000, `${r.ms}ms`);
  await sleep(12000); const m = (await maint()).json;
  check("S4b", "核心卡住：值班員判『忙碌』，不判維修", m?.maintenance === false && m?.core?.state === "unresponsive" && m?.busy?.busy === true, `state=${m?.core?.state}`);
  mode = "ok"; await waitFor(async () => (await maint()).json?.core?.state === "ok", 20000, 1000);

  // S5 回應中途卡住
  mode = "stall-body"; r = await call(P.gate, "/x", { timeout: 10000 });
  check("S5", "回應傳到一半卡住：Gate 中止連線（不無限等）", (r.aborted || r.error) && r.ms < 6000, `${r.ms}ms`); mode = "ok";

  // S6 Gate 掛
  kill("gate"); await sleep(500);
  r = await call(P.gate, "/x"); check("S6a", "Gate 掛：入口連線被拒（App 應走旁路）", r.error === "ECONNREFUSED");
  r = await call(P.core, "/x"); check("S6b", "Gate 掛：旁路直連核心仍可用", r.status === 200);
  const gd = await waitFor(async () => { const j = await call(P.wd, "/maint/status", { headers: { "tailscale-user-login": LOGIN } }); return j.json?.gate?.state === "down"; }, 12000, 1000);
  check("S6c", "Gate 掛：值班員偵測到並記錄", !!gd);
  startGate(); const gu = await waitFor(async () => (await call(P.gate, "/x")).status === 200, 15000); check("S6d", "Gate 重啟後恢復", !!gu);

  // S7 值班員掛：Gate 備援
  kill("wd"); await sleep(500);
  r = await maint(); check("S7a", "值班員掛：/maint 回 503 WATCHDOG_UNAVAILABLE", r.status === 503 && r.json?.code === "WATCHDOG_UNAVAILABLE");
  await call(P.gate, "/x"); // 先成功一次，讓「最後成功時間」從現在起算
  await stopCore(); await sleep(8000);
  r = await call(P.gate, "/x"); check("S7b", "值班員掛＋核心停：仍回 CORE_UNREACHABLE（未達 15 秒不升格）", r.json?.code === "CORE_UNREACHABLE", `${r.json?.code}`);
  await sleep(10000); r = await call(P.gate, "/x");
  check("S7c", "值班員掛＋核心停 ≥15 秒：Gate 備援升格維修（source=gate-fallback）", r.json?.code === "PLATFORM_MAINTENANCE" && r.json?.source === "gate-fallback", `${r.json?.code}/${r.json?.source}`);

  // S8 全掛
  kill("gate"); await startCore(); await sleep(500);
  r = await call(P.core, "/x"); check("S8", "Gate＋值班員都掛：旁路直連核心仍可用", r.status === 200);
} catch (e) { check("ERR", "演練腳本例外", false, e.message); }
finally {
  kill("gate"); kill("wd"); try { await stopCore(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
}
const failed = results.filter((x) => !x.ok);
console.log(`\n演練結果：${results.length - failed.length}/${results.length} 通過${failed.length ? `；失敗：${failed.map((x) => x.id).join("、")}` : ""}`);
process.exit(failed.length ? 1 : 0);
