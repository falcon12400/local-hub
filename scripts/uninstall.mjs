// 移除平台（安裝到一半也能用）。
//   node scripts/uninstall.mjs                  只列出會做什麼
//   node scripts/uninstall.mjs --yes            執行（資料夾保留）
//   node scripts/uninstall.mjs --yes --delete-folder   連這個資料夾一起刪
// 不會動：你的 Claude／Codex 帳號與對話紀錄、Tailscale 本身、你自己裝的軟體。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unixProcessTable } from "../src/platform.mjs";
import { uninstall } from "./setup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8702);
const GATEWAY = Number(process.env.APP_GATEWAY_PORT || 8706);

// tailscale serve status --json 裡，指向本平台的那幾個對外埠
export function serveTargets(status, gatewayPort = GATEWAY) {
  return Object.entries(status?.Web || {}).filter(([, site]) => Object.values(site.Handlers || {}).some((h) => String(h.Proxy || "").endsWith(`127.0.0.1:${gatewayPort}`)))
    .map(([host]) => { const port = host.split(":").pop(); return { port, scheme: status.TCP?.[port]?.HTTPS ? "https" : "http" }; });
}

const findTailscale = () => ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"].find((f) => fs.existsSync(f)) || null;

async function gatewayPids() {
  const script = path.join(ROOT, "src", "app-gateway.mjs");
  if (process.platform !== "win32") return ((await unixProcessTable()) || []).filter((p) => p.command.includes(script)).map((p) => p.pid);
  const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true });
  return out.split(/\r?\n/).filter((l) => l.toLowerCase().includes(script.toLowerCase())).map((l) => Number(l.split("\t")[0]));
}

async function main(args) {
  if (!args.includes("--yes")) {
    console.log(`會做這些事（加上 --yes 才執行）：
1. 移除設定精靈裝過的技能、Claude 通知掛勾與狀態列、開機自動啟動
2. 停止這個資料夾的平台
3. 關閉指向平台的手機連線（tailscale serve）
4. 加上 --delete-folder 時刪除 ${ROOT}（含平台的訊息紀錄，以及 work/ 裡新對話的工作資料夾）`);
    return;
  }
  for (const line of uninstall()) console.log(line);

  let other = null;
  try {
    const h = await (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) })).json();
    if (h.root === ROOT) { process.kill(h.pid); console.log("已停止平台"); await new Promise((r) => setTimeout(r, 1500)); }
    else other = h.root || "位置不明";
  } catch {}
  for (const pid of await gatewayPids()) { try { process.kill(pid); console.log("已停止手機連線入口"); } catch {} }

  // 另一個資料夾的平台還在用同一個埠時，不動它的對外連線
  const tailscale = findTailscale();
  if (other) console.log(`埠 ${PORT} 上是另一個平台（${other}），沒有動它和手機連線`);
  else if (tailscale) {
    try {
      const status = JSON.parse(execFileSync(tailscale, ["serve", "status", "--json"], { encoding: "utf8", timeout: 30000, windowsHide: true }) || "{}");
      for (const t of serveTargets(status)) { execFileSync(tailscale, ["serve", `--${t.scheme}=${t.port}`, "off"], { timeout: 30000, windowsHide: true }); console.log(`已關閉手機連線（${t.scheme} ${t.port}）`); }
    } catch (e) { console.log(`手機連線沒有關成功，請自行執行 tailscale serve status 檢查：${e.message}`); }
  }

  if (!args.includes("--delete-folder")) return console.log(`完成。資料夾保留在 ${ROOT}`);
  // 只刪安裝程式裝出來的資料夾，避免誤刪原始碼
  if (!fs.existsSync(path.join(ROOT, "data", "installed-by-installer"))) return console.log("這個資料夾不是安裝程式裝的，沒有刪除。要刪請自己刪。");
  process.chdir(os.tmpdir());
  try { fs.rmSync(ROOT, { recursive: true, force: true }); console.log(`已刪除 ${ROOT}`); }
  catch (e) { console.log(`資料夾沒刪乾淨（${e.code}），請關掉開著它的視窗後自己刪：${ROOT}`); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main(process.argv.slice(2));
