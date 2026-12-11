// 一個指令裝好：node scripts/install.mjs
// 只改這個資料夾（套件、data/）並啟動平台。技能、通知掛勾、開機自動啟動、手機連線、登入，
// 全部由使用者在設定精靈自己按。移除：node scripts/uninstall.mjs
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8702);
const BASE = `http://127.0.0.1:${PORT}`;
const say = (t) => console.log(t);
const stop = (t) => { console.error(t); process.exit(1); };
const health = async () => { try { return await (await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) })).json(); } catch { return null; } };

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) stop(`需要 Node.js 22.13 以上，目前是 ${process.versions.node}`);
if (!["darwin", "win32"].includes(process.platform)) stop("目前只支援 Mac 和 Windows");

const running = await health();
if (running) {
  if (running.root !== ROOT) stop(`${BASE} 已經有另一個平台在執行（${running.root || "位置不明"}），沒有安裝。請先把那一個移除。`);
  say(`這個資料夾的平台已經在執行。設定頁：${BASE}/setup`);
  process.exit(0);
}

say("1/3 安裝套件…");
execSync("npm install --no-audit --no-fund", { cwd: ROOT, stdio: "inherit" });

say("2/3 寫入初始設定…");
const { applyConfig } = await import("./setup.mjs"); // npm install 之後才載入
for (const line of applyConfig()) say(`  ${line}`);
fs.writeFileSync(path.join(ROOT, "data", "installed-by-installer"), new Date().toISOString() + "\n");

say("3/3 啟動平台…");
const startCommand = path.join(ROOT, "scripts", "mac", "start.command");
if (process.platform === "darwin") {
  for (const f of fs.readdirSync(path.dirname(startCommand)).filter((n) => n.endsWith(".command"))) fs.chmodSync(path.join(path.dirname(startCommand), f), 0o755);
  // 要在桌面工作階段啟動才讀得到鑰匙圈裡的登入
  if (process.env.SSH_CONNECTION) { say(`套件裝好了。你是從遠端連線執行的，請使用者在 Mac 上按兩下：${startCommand}`); process.exit(0); }
  execFileSync("open", [startCommand]);
} else {
  fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
  const log = fs.openSync(path.join(ROOT, "logs", "server.out"), "a");
  spawn(process.execPath, ["src/server.mjs"], {
    cwd: ROOT, detached: true, windowsHide: true, stdio: ["ignore", log, log],
    env: { ...process.env, HUB_WORK_ROOT: process.env.HUB_WORK_ROOT || path.join(ROOT, "work"), HUB_SHARED_DIR: process.env.HUB_SHARED_DIR || path.join(ROOT, "work", "shared") },
  }).unref();
}

let ok = false;
for (let i = 0; i < 40 && !ok; i++) { await new Promise((r) => setTimeout(r, 1500)); ok = (await health())?.root === ROOT; }
if (!ok) stop(`平台沒有啟動成功，請看 ${path.join(ROOT, "logs", "server.out")}`);
if (process.platform === "win32") spawn("cmd", ["/c", "start", "", `${BASE}/setup`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
say(`\n裝好了。請使用者在打開的設定精靈按按鈕完成剩下的步驟：${BASE}/setup\n移除方式：node ${path.join(ROOT, "scripts", "uninstall.mjs")}`);
