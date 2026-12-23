// 把外部程式的 spawn 移出主執行緒（docs/DISK-BUSY-DESIGN.md 規則 1、2）。
// - execOff：Windows 上交給常駐子程序 spawn-worker.mjs 執行；子程序掛了就重開，連續失敗才退回主執行緒直接 spawn。
// - sharedClaudeAgents：所有呼叫端共用同一份 `claude agents --json --all` 快照（預設 30 秒內重用、同時只跑一個）。
import { fork, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WIN } from "../platform.mjs";

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "spawn-worker.mjs");
let worker = null, seq = 0, failures = 0;
const pending = new Map();

function direct(file, args, { timeoutMs = 60000, cwd, env } = {}) {
  return new Promise((resolve) => {
    let child, out = "", timedOut = false;
    try { child = spawn(file, args, { windowsHide: true, cwd, env: env || process.env }); }
    catch (e) { return resolve({ code: -1, out: e.message, timedOut: false }); }
    child.stdout?.on("data", (c) => (out += c)); child.stderr?.on("data", (c) => (out += c));
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: e.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
}

function ensureWorker() {
  if (worker && worker.connected) return worker;
  if (failures >= 3) return null;
  try {
    const w = fork(workerFile, [], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
    w.on("message", (m) => { if (m?.type !== "result") return; const p = pending.get(m.id); if (!p) return; pending.delete(m.id); clearTimeout(p.guard); failures = 0; p.resolve({ code: m.code, out: m.out, timedOut: m.timedOut }); });
    w.on("exit", () => { if (worker === w) worker = null; failures += 1; for (const [id, p] of pending) { if (p.w === w) { pending.delete(id); clearTimeout(p.guard); p.resolve(direct(p.file, p.args, p.opts)); } } });
    w.unref(); w.channel?.unref?.();
    worker = w; return w;
  } catch { failures += 1; return null; }
}

export function execOff(file, args = [], opts = {}) {
  if (!WIN || process.env.HUB_EXEC_DIRECT === "1") return direct(file, args, opts);
  const w = ensureWorker();
  if (!w) return direct(file, args, opts);
  return new Promise((resolve) => {
    const id = ++seq;
    // 子程序本身的逾時之外再加保險：超過太久沒回就當失敗，避免 Promise 永遠不結束
    const guard = setTimeout(() => { if (pending.delete(id)) resolve({ code: -1, out: "spawn worker 沒有回應", timedOut: true }); }, (opts.timeoutMs || 60000) + 15000);
    guard.unref?.();
    pending.set(id, { resolve, guard, w, file, args, opts });
    try { w.send({ type: "exec", id, file, args, opts: { timeoutMs: opts.timeoutMs, cwd: opts.cwd, env: opts.env } }); }
    catch { pending.delete(id); clearTimeout(guard); resolve(direct(file, args, opts)); }
  });
}

const cleanAnsi = (s) => String(s || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim();

// 共用的 Claude 名冊快照
const snap = { rows: null, at: 0, inflight: null };
export function sharedClaudeAgents(exe, { maxAgeMs = 30000, timeoutMs = 30000, cwd } = {}) {
  if (!exe) return Promise.resolve(null);
  if (snap.rows && Date.now() - snap.at <= maxAgeMs) return Promise.resolve(snap.rows);
  if (snap.inflight) return snap.inflight;
  snap.inflight = execOff(exe, ["agents", "--json", "--all"], { timeoutMs, cwd }).then((r) => {
    let rows = null;
    if (r.code === 0 && !r.timedOut) { try { const v = JSON.parse(cleanAnsi(r.out)); rows = Array.isArray(v) ? v : null; } catch {} }
    if (rows) { snap.rows = rows; snap.at = Date.now(); }
    return rows;
  }).finally(() => { snap.inflight = null; });
  return snap.inflight;
}
export function invalidateClaudeAgents() { snap.at = 0; }
export function _resetForTest() { snap.rows = null; snap.at = 0; snap.inflight = null; }
