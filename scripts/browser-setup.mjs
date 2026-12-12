// 網頁操作（選用功能）：讓平台上的對話經「工作」操作你授權的 Chrome。預設沒裝；你的 AI 判斷需要時才裝。
//   node scripts/browser-setup.mjs --status      裝了沒、連線好了沒（不會啟動任何東西）
//   node scripts/browser-setup.mjs --install     下載 chrome-devtools-mcp 到 data/browser（要網路，約 1 分鐘）
//   node scripts/browser-setup.mjs --start       啟動連線程序（daemon）；之後使用者要在 Chrome 按一次「允許」
//   node scripts/browser-setup.mjs --uninstall   刪掉 data/browser（不影響其他資料）
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseDaemonStatus } from "../src/browser/service.mjs";
import { cfgPath } from "../src/config-path.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = (root) => path.join(root, "data", "browser");
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch { return {}; } };
export const cliOf = (root = ROOT) => readJson(cfgPath(path.join(root, "data"), "browser-config.json")).cli || path.join(DIR(root), "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools.js");
const tmpOf = (root = ROOT) => { const c = readJson(cfgPath(path.join(root, "data"), "browser-config.json")).cliTempDir; const d = c || path.join(DIR(root), "tmp"); fs.mkdirSync(d, { recursive: true }); return d; };
const envOf = (root) => { const t = tmpOf(root); return { ...process.env, TMP: t, TEMP: t, TMPDIR: t }; };

export function status(root = ROOT) {
  const cli = cliOf(root);
  if (!fs.existsSync(cli)) return { installed: false, next: "node scripts/browser-setup.mjs --install" };
  let out = ""; try { out = execFileSync(process.execPath, [cli, "status"], { encoding: "utf8", timeout: 20000, windowsHide: true, env: envOf(root) }); } catch (e) { out = String(e.stdout || ""); }
  const d = parseDaemonStatus(out), auto = d.args.some((a) => /^--(auto-?connect|browser-?url)/i.test(String(a)));
  return { installed: true, daemonRunning: d.running, autoConnect: auto, ready: d.running && auto,
    next: d.running && auto ? "已就緒，可以送瀏覽器工作" : "node scripts/browser-setup.mjs --start，然後請使用者在電腦的 Chrome 按「允許」" };
}

export function install(root = ROOT) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) return { ok: false, message: "需要 Node.js 20.19 以上（建議 22）。" };
  const dir = DIR(root); fs.mkdirSync(dir, { recursive: true });
  const pkg = path.join(dir, "package.json");
  if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, JSON.stringify({ name: "local-hub-browser", private: true }, null, 2));
  // 對話裡的 PATH 常找不到 npm：把目前這個 node 所在的資料夾放在最前面
  execSync("npm install chrome-devtools-mcp@^1 --no-audit --no-fund", { cwd: dir, stdio: "ignore", timeout: 300000, windowsHide: true, env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}` } });
  if (!fs.existsSync(cliOf(root))) return { ok: false, message: "安裝完成但找不到 chrome-devtools 程式，請看 npm 的輸出。" };
  return { ok: true, message: "已安裝。下一步：node scripts/browser-setup.mjs --start，然後請使用者在電腦的 Chrome 按「允許」。" };
}

export function start(root = ROOT) {
  const cli = cliOf(root);
  if (!fs.existsSync(cli)) return { ok: false, message: "還沒安裝，請先 --install。" };
  const child = spawn(process.execPath, [cli, "start", "--auto-connect", "--no-javascript-evaluation"], { detached: true, stdio: "ignore", windowsHide: true, env: envOf(root) });
  child.unref();
  return { ok: true, message: "已啟動連線程序。請使用者在電腦的 Chrome 按一次「允許遠端偵錯」（30 秒內）；Chrome 需 144 以上，並在 chrome://inspect/#remote-debugging 開啟遠端偵錯。之後用 --status 確認 ready。" };
}

export function uninstall(root = ROOT) {
  const cli = cliOf(root);
  if (fs.existsSync(cli)) { try { execFileSync(process.execPath, [cli, "stop"], { timeout: 20000, windowsHide: true, env: envOf(root) }); } catch {} }
  fs.rmSync(DIR(root), { recursive: true, force: true });
  return { ok: true, message: "已移除 data/browser（網頁操作功能回到未安裝）。" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const a = process.argv[2];
  const out = a === "--install" ? install() : a === "--start" ? start() : a === "--uninstall" ? uninstall() : a === "--status" ? status() : { error: "用法：--status | --install | --start | --uninstall" };
  console.log(JSON.stringify(out, null, 2));
  if (out.ok === false || out.error) process.exitCode = 1;
}
