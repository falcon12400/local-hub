// 程序操作：找出對話的程序樹、凍結（暫停＋清出工作集）、解凍。
// 規則（ARCHITECTURE.md「生命週期模組必須遵守的規則」第 7 條）：只凍結對話本體與它的子程序（MCP 等），
// 不凍結 bg-pty-host（它的父程序），以免 claude agents／attach／背景服務卡住。
import { execFile } from "node:child_process";
import { execOff } from "./exec-off.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WIN, unixProcessTable, availableMemoryMB } from "../platform.mjs";
import os from "node:os";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FREEZE_PS1 = path.join(root, "scripts", "freeze.ps1");

// PowerShell 在常駐子程序裡啟動，不卡主執行緒（docs/DISK-BUSY-DESIGN.md 規則 1）
async function ps(command, timeout = 30000) {
  const r = await execOff("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: timeout });
  return r.code === 0 && !r.timedOut ? r.out : null;
}

// 所有程序（pid、父 pid、名稱、工作集 MB）
export async function processTable() {
  if (!WIN) return unixProcessTable();
  const out = await ps("Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,[math]::Round($_.WorkingSetSize/1MB) }");
  if (!out) return null;
  return out.split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, name, ws] = l.split("|"); return { pid: +pid, ppid: +ppid, name, ws: +ws }; });
}

// 清單用的程序表快照：maxAgeMs 內重用、同時只查一次（凍結等動作照舊用 processTable() 拿最新的）
const tableSnap = { rows: null, at: 0, inflight: null };
export function processTableCached(maxAgeMs = 60000) {
  if (tableSnap.rows && Date.now() - tableSnap.at <= maxAgeMs) return Promise.resolve(tableSnap.rows);
  if (tableSnap.inflight) return tableSnap.inflight;
  tableSnap.inflight = processTable().then((rows) => { if (rows) { tableSnap.rows = rows; tableSnap.at = Date.now(); } return rows || tableSnap.rows; }).finally(() => { tableSnap.inflight = null; });
  return tableSnap.inflight;
}

// 對話本體 pid 加上它所有子孫程序（不含父程序 pty-host、不含 conhost）
export function treeOf(rootPid, table) {
  const out = [], queue = [rootPid];
  while (queue.length) {
    const p = queue.shift();
    const row = table.find((r) => r.pid === p);
    if (!row) continue;
    if (!/^conhost\.exe$/i.test(row.name)) out.push(row);
    for (const c of table.filter((r) => r.ppid === p)) queue.push(c.pid);
  }
  return out;
}

function runFreeze(action, pids) {
  if (!WIN) { // Mac／Linux：暫停／繼續用訊號即可
    const results = pids.map((pid) => { try { process.kill(pid, action === "freeze" ? "SIGSTOP" : "SIGCONT"); return { pid, ok: true }; } catch (e) { return { pid, ok: false, error: e.code }; } });
    return Promise.resolve({ ok: results.every((r) => r.ok), results });
  }
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", FREEZE_PS1, "-Action", action, "-Pids", pids.join(",")], { windowsHide: true, timeout: 60000 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: err.message, results: [] });
      const results = stdout.split(/\r?\n/).filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      resolve({ ok: results.length === pids.length && results.every((r) => r.ok), results });
    });
  });
}

export const freezePids = (pids) => runFreeze("freeze", pids);
export const thawPids = (pids) => runFreeze("thaw", pids);

export async function availableMB() {
  if (!WIN) return availableMemoryMB();
  const out = await ps("[math]::Round((Get-Counter '\\Memory\\Available MBytes').CounterSamples[0].CookedValue)");
  return out ? Number(out.trim()) : null;
}
