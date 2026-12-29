// 收到手機的診斷紀錄時，順手把「主機端同一時段」的紀錄存進同一份報告（使用者 #3210），事後不用再翻日誌對時間。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function tailLines(file, maxBytes = 256 * 1024) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size; const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString("utf8").split("\n"); if (start > 0) lines.shift();
      return lines;
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

// 取出時間落在 [fromMs, toMs] 的行（行首為 [ISO 時間]）
export function linesBetween(file, fromMs, toMs, max = 60) {
  const out = [];
  for (const l of tailLines(file)) {
    const m = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\]/.exec(l); if (!m) continue;
    const t = Date.parse(m[1]); if (t >= fromMs && t <= toMs) out.push(l.slice(0, 300));
  }
  return out.slice(-max);
}

export function collectHostContext({ logsDir, dataDir, perf = null, fromMs, toMs, now = Date.now } = {}) {
  const to = Number.isFinite(toMs) ? toMs : now();
  const from = Number.isFinite(fromMs) ? fromMs : to - 10 * 60_000;
  const lo = Math.min(from, to) - 30_000, hi = Math.max(from, to) + 60_000; // 前後多留一點
  const pick = (name) => linesBetween(path.join(logsDir, name), lo, hi);
  let watchdog = null; try { watchdog = JSON.parse(fs.readFileSync(path.join(dataDir, "watchdog-state.json"), "utf8")); } catch {}
  return {
    capturedAt: new Date(now()).toISOString(),
    window: { from: new Date(lo).toISOString(), to: new Date(hi).toISOString() },
    memory: { freeMB: Math.round(os.freemem() / 1048576), totalMB: Math.round(os.totalmem() / 1048576), coreRssMB: Math.round(process.memoryUsage().rss / 1048576) },
    loadSummary: perf?.summary?.() ?? null,
    perfLog: pick("perf.log"), watchdogLog: pick("watchdog.log"), serverLog: pick("server.log").slice(-30),
    watchdogState: watchdog,
  };
}

// 只留最近 N 份、且不超過 maxAgeDays 天
export function pruneDiagnostics(dir, { keep = 300, maxAgeDays = 30, keepManual = 100, manualAgeDays = 90, now = Date.now } = {}) {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const old = [];
    // 使用者手動回報和自動紀錄各有自己的名額與期限：自動紀錄一天就能寫滿 300 份。
    const manual = (f) => f.endsWith("-manual.json");
    for (const [group, max, days] of [[files.filter((f) => !manual(f)), keep, maxAgeDays], [files.filter(manual), keepManual, manualAgeDays]]) {
      const cutoff = now() - days * 86400_000, over = Math.max(0, group.length - max);
      group.forEach((f, i) => { try { if (i < over || fs.statSync(path.join(dir, f)).mtimeMs < cutoff) old.push(f); } catch {} });
    }
    for (const f of old) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
    return old.length;
  } catch { return 0; }
}
