// Windows 與 Mac／Linux 的差異集中在這裡：程式在哪裡、設定資料夾在哪裡、怎麼列程序與結束程序樹。
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cfgPath } from "./config-path.mjs";

export const WIN = process.platform === "win32";
const exists = (f) => Boolean(f) && fs.existsSync(f);

// 個人的資料夾位置放在使用者自己的 data/config/paths.json（不進程式碼、不進 GitHub）：
//   { "workRoot": "...", "sharedDir": "...", "codexHome": "..." }  都可省略；優先序：環境變數 > paths.json > 預設
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function pathsConfig() {
  try { return JSON.parse(fs.readFileSync(cfgPath(process.env.HUB_DATA || path.join(PROJECT_ROOT, "data"), "paths.json"), "utf8").replace(/^\uFEFF/, "")); } catch { return {}; }
}
const configured = (key) => { const v = pathsConfig()[key]; return typeof v === "string" && v.trim() ? v.trim() : null; };

// Windows：npm 裝的 claude.cmd 旁邊才是真正的 claude.exe（直接 spawn "claude" 找不到）
const fromShims = (out) => String(out).split(/\r?\n/).filter(Boolean)
  .map((shim) => path.join(path.dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")).find(exists) || null;
// Mac／Linux：背景服務的 PATH 很短，用固定位置找
const unixClaude = () => [process.env.CLAUDE_EXE, path.join(os.homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"].find(exists) || null;

export function findClaude() {
  if (!WIN) return Promise.resolve(unixClaude());
  return new Promise((resolve) => execFile("where.exe", ["claude.cmd"], { windowsHide: true }, (err, out) => resolve(err ? null : fromShims(out))));
}
export function findClaudeSync() {
  if (!WIN) return unixClaude();
  try { return fromShims(execFileSync("where.exe", ["claude.cmd"], { windowsHide: true, encoding: "utf8" })); } catch { return null; }
}

export function findCodexUnix() {
  return [process.env.CODEX_EXE, "/Applications/Codex.app/Contents/Resources/codex", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex", path.join(os.homedir(), ".local", "bin", "codex")].find(exists) || null;
}
export const codexHomeDir = () => process.env.CODEX_HOME || configured("codexHome") || path.join(os.homedir(), ".codex");
export const claudeHomeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
export const agyExePath = () => process.env.AGY_EXE || (WIN
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")
  : path.join(os.homedir(), ".local", "bin", "agy"));
// 平台自己放工作資料夾的地方
export const workRoot = () => process.env.HUB_WORK_ROOT || configured("workRoot") || path.join(os.homedir(), "local-hub-work");

// Mac／Linux 的程序表（pid、父 pid、名稱、記憶體 MB、完整指令）
export function unixProcessTable() {
  return new Promise((resolve) => execFile("ps", ["-axww", "-o", "pid=,ppid=,rss=,command="], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 }, (err, out) => {
    if (err) return resolve(null);
    resolve(String(out).split("\n").map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
      .map((m) => ({ pid: +m[1], ppid: +m[2], ws: Math.round(+m[3] / 1024), name: path.basename(m[4].split(" ")[0]), command: m[4] })));
  }));
}

// 開 Claude 前要求的最少可用記憶體。Mac 會壓縮記憶體、可用量本來就偏低，8 GB 機型常在 2 GB 以下
export const defaultMinFreeMB = () => (process.platform === "darwin" ? 1024 : 2048);

// 同名程式加總，取最吃記憶體的前幾名
export function topByName(rows, count = 10) {
  const sum = new Map();
  for (const r of rows) { const e = sum.get(r.name) || { n: r.name, c: 0, mb: 0 }; e.c++; e.mb += r.ws; sum.set(r.name, e); }
  return [...sum.values()].sort((a, b) => b.mb - a.mb).slice(0, count);
}

// 可用記憶體（MB）。Mac 的 os.freemem() 只算完全沒用到的頁，會長期顯示快沒記憶體；要加上隨時可回收的部分。
export const parseVmStat = (text) => {
  const page = Number(text.match(/page size of (\d+)/)?.[1]);
  const pages = ["free", "inactive", "speculative", "purgeable"].map((k) => Number(text.match(new RegExp(`Pages ${k}:\\s+(\\d+)`))?.[1] || 0)).reduce((a, b) => a + b, 0);
  return page && pages ? Math.round((page * pages) / 1048576) : null;
};
export function availableMemoryMB() {
  if (process.platform === "darwin") {
    try { const mb = parseVmStat(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 5000 })); if (mb) return mb; } catch {}
  }
  return Math.round(os.freemem() / 1048576);
}

// node-pty 附的 spawn-helper 安裝後沒有執行權限，Mac 上會「posix_spawnp failed」，訊息送不進 Claude 對話
export function ensurePtyHelper(root, platform = process.platform) {
  if (platform === "win32") return;
  const base = path.join(root, "node_modules", "node-pty", "prebuilds");
  let dirs = [];
  try { dirs = fs.readdirSync(base).filter((d) => d.startsWith(platform)); } catch { return; }
  for (const d of dirs) { try { fs.chmodSync(path.join(base, d, "spawn-helper"), 0o755); } catch {} }
}

// 結束整棵程序樹
export async function killTree(pid) {
  if (WIN) return void execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  const table = (await unixProcessTable()) || [];
  const all = [pid];
  for (let i = 0; i < all.length; i++) for (const r of table) if (r.ppid === all[i] && !all.includes(r.pid)) all.push(r.pid);
  for (const p of all.reverse()) { try { process.kill(p, "SIGKILL"); } catch {} }
}

// 對話之間共用的規範、工作紀錄、記憶資料夾，與新對話要先讀的入口文件（沒有就不提）
export const sharedDir = () => process.env.HUB_SHARED_DIR || configured("sharedDir") || path.join(workRoot(), "shared-notes");
export const startDocPath = () => { const f = path.join(os.homedir(), "Desktop", "AGENT-START-HERE.md"); return exists(f) ? f : null; };
