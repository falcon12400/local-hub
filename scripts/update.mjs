// 更新平台（設定頁的「更新」按鈕用；使用者按了才會做）。
//   node scripts/update.mjs --check   只看有沒有新版（向下載來源讀版本，不送出任何資料）
//   node scripts/update.mjs --apply   下載新版 → 裝套件 → 重啟平台；啟動失敗就退回原本版本
// data/ 和 work/ 不在版本控管內，更新不會動到。
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8702);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// core.fileMode=false：安裝時加過執行權限，不算「檔案被改過」
const git = (root, ...args) => execFileSync("git", ["-c", "core.fileMode=false", "-C", root, ...args], { encoding: "utf8", timeout: 60000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

export function check({ root = ROOT } = {}) {
  let current;
  try { current = git(root, "log", "-1", "--format=%h"); } catch { return { supported: false, message: "這份平台不是用 git 下載的，不能自動更新。" }; }
  try {
    git(root, "fetch", "--quiet", "origin");
    const behind = Number(git(root, "rev-list", "--count", "HEAD..@{upstream}"));
    const changes = behind ? git(root, "log", "--format=%s", "-8", "HEAD..@{upstream}").split("\n") : [];
    return { supported: true, current, behind, changes, message: behind ? `有新版（${behind} 項改動）` : "已經是最新版" };
  } catch (e) { return { supported: true, current, behind: null, message: `沒辦法檢查新版：${String(e.stderr || e.message).trim().split("\n")[0]}` }; }
}

const health = async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) })).json(); } catch { return null; } };

async function restartPlatform(root) {
  const running = await health();
  if (running) {
    if (running.root !== root) throw new Error(`埠 ${PORT} 上是另一個平台（${running.root || "位置不明"}）`);
    // 等送到一半的訊息送完再停
    try { await fetch(`http://127.0.0.1:${PORT}/api/restart/drain`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub" }, body: JSON.stringify({ maxWaitSeconds: 60 }), signal: AbortSignal.timeout(70000) }); } catch {}
    process.kill(running.pid);
    for (let i = 0; i < 40 && (await health()); i++) await sleep(500);
  }
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  const log = fs.openSync(path.join(root, "logs", "server.out"), "a");
  spawn(process.execPath, [path.join(root, "src", "server.mjs")], { cwd: root, detached: true, windowsHide: true, stdio: ["ignore", log, log] }).unref();
  for (let i = 0; i < 60; i++) { await sleep(1000); if ((await health())?.root === root) return true; }
  return false;
}

const installPackages = (root) => execSync("npm install --no-audit --no-fund", { cwd: root, stdio: "ignore", timeout: 300000, windowsHide: true, env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` } });

export async function apply({ root = ROOT, install = installPackages, restart = restartPlatform } = {}) {
  const info = check({ root });
  if (!info.supported || info.behind === null) return { ok: false, message: info.message };
  if (!info.behind) return { ok: true, message: "已經是最新版" };
  const dirty = git(root, "status", "--porcelain", "--untracked-files=no");
  if (dirty) return { ok: false, message: `資料夾裡的程式被改過，為了不蓋掉，沒有更新：${dirty.split("\n").slice(0, 3).join("；")}` };
  const old = git(root, "rev-parse", "HEAD");
  try { git(root, "merge", "--ff-only", "--quiet", "@{upstream}"); }
  catch { return { ok: false, message: "本機版本和下載來源對不起來，沒有更新。" }; }
  try {
    install(root);
    if (!(await restart(root))) throw new Error("新版沒有啟動成功");
    return { ok: true, message: `更新完成（${git(root, "log", "-1", "--format=%h")}）` };
  } catch (e) {
    git(root, "reset", "--hard", "--quiet", old); // 前面確認過沒有本機改動
    let back = false;
    try { install(root); back = await restart(root); } catch {}
    return { ok: false, message: `更新失敗（${e.message}），${back ? "已退回原本版本。" : "退回後平台沒有啟動，請看 logs/server.out。"}` };
  }
}

export const statusFile = (root = ROOT) => path.join(root, "data", "update-status.json");
export const writeStatus = (value, root = ROOT) => { fs.mkdirSync(path.dirname(statusFile(root)), { recursive: true }); fs.writeFileSync(statusFile(root), JSON.stringify({ ...value, at: new Date().toISOString() })); };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes("--apply")) {
    writeStatus({ state: "updating" });
    let r;
    try { r = await apply(); } catch (e) { r = { ok: false, message: e.message }; }
    writeStatus({ state: r.ok ? "done" : "failed", message: r.message });
    console.log(r.message);
  } else console.log(check().message);
}
