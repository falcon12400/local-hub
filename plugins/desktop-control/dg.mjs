#!/usr/bin/env node
// dg：AI 用的電腦操作命令列（看畫面、滑鼠、鍵盤）。每次呼叫都是一個很短的程序：
//   1. 檢查共用的 desktop-gateway（127.0.0.1:8714）有沒有在跑，沒有就自動叫起來（約 1.3 秒），之後它一直開著；
//   2. 送出一個動作，印出結果；截圖存成 PNG 檔並印出路徑（再用 Read 看）。
// 排隊：同一時間只有一個對話能動滑鼠鍵盤；做完請 release_desktop。
// 安全：工具不擋任何動作。使用前請先讀同資料夾的 SAFETY.md。要先由使用者在電腦啟用插件。
//
// AI 從非互動 shell 呼叫時，請用無視窗包裝器（保留 stdout、stderr、exit code）：
//   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File <本資料夾>\dg-hidden.ps1 <指令與參數>
// 下面直接 node 的範例只供已開啟終端機的人工除錯；座標沒加 windowId 就是螢幕座標：
//   node <本資料夾>\dg.mjs help
//   node <本資料夾>\dg.mjs screenshot                                 → 整個桌面，印出 PNG 路徑
//   node <本資料夾>\dg.mjs list_windows
//   node <本資料夾>\dg.mjs capture_window windowId=123456            → 單一視窗（視窗內座標）
//   node <本資料夾>\dg.mjs read_ui_tree windowId=123456              → 元素清單（含 index）
//   node <本資料夾>\dg.mjs click x=500 y=300                         （螢幕座標）
//   node <本資料夾>\dg.mjs click windowId=123456 elementIndex=7      （或 windowId＋視窗內 x、y）
//   node <本資料夾>\dg.mjs click x=500 y=300 button=right            （double=true 雙擊）
//   node <本資料夾>\dg.mjs scroll x=500 y=300 clicks=-3              （負數往下）
//   node <本資料夾>\dg.mjs drag x1=100 y1=100 x2=300 y2=100
//   node <本資料夾>\dg.mjs type_text text="你好"                      （打在目前前景視窗；加 windowId 會先切過去）
//   node <本資料夾>\dg.mjs press_keys keys=ctrl+s                    （加 windowId 會先切過去）
//   node <本資料夾>\dg.mjs release_desktop                           （做完歸還電腦）
// 身分：Claude 對話用 CLAUDE_CODE_SESSION_ID、Codex 用 CODEX_THREAD_ID，自動判斷（--as claude|codex 可指定）。
// 金鑰：環境變數 DESKTOP_GATEWAY_KEY；沒有就讀 data\keys.json 中同名的金鑰。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveCallerIdentity } from "./src/caller-identity.mjs";
import { blockedReason, dataDir } from "./src/gate.mjs";
import crypto from "node:crypto";

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DESKTOP_GATEWAY_PORT) || 8714;
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(`--${n}`); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const asFlag = flag("as"), jsonFlag = flag("json"), ownerFlag = flag("owner");
const [tool, ...rest] = argv;

function die(msg, code = 2) { console.error(msg); process.exit(code); }

if (!tool || tool === "help" || tool === "--help") {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
  process.exit(0);
}

// ---- 開關 ----
const off = blockedReason();
if (off) die(off, 4);

// ---- 身分與金鑰 ----
let { caller, owner } = resolveCallerIdentity({ as: asFlag, owner: ownerFlag });
if (!caller || !owner) die("無法判斷是哪個 AI 對話（沒有 CLAUDE_CODE_SESSION_ID 或 CODEX_THREAD_ID）。請加 --as <金鑰名稱> --owner other:<名稱>");
const keysFile = path.join(dataDir, "keys.json");
if (!fs.existsSync(keysFile)) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(keysFile, JSON.stringify(Object.fromEntries(["claude", "codex", "agy"].map((n) => [n, crypto.randomBytes(24).toString("hex")])), null, 2)); }
let key = process.env.DESKTOP_GATEWAY_KEY;
if (!key) { try { key = JSON.parse(fs.readFileSync(path.join(dataDir, "keys.json"), "utf8"))[caller]; } catch {} }
if (!key) die(`找不到「${caller}」的金鑰（data\\keys.json）`);

// ---- 參數：key=value（整數自動轉數字），或 --json '{...}' ----
let args = {};
if (jsonFlag) { try { args = JSON.parse(jsonFlag); } catch { die("--json 不是合法的 JSON"); } }
for (const a of rest) {
  const i = a.indexOf("="); if (i < 1) die(`參數要寫成 名稱=值：${a}`);
  const k = a.slice(0, i), v = a.slice(i + 1);
  if (v === "" && k !== "text") die(`參數 ${k} 是空的`);
  args[k] = k !== "text" && k !== "keys" && /^-?\d+$/.test(v) ? Number(v) : v;
}

// ---- HTTP ----
function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: "127.0.0.1", port: PORT, path: p, method, timeout: 120000, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...(data ? { "Content-Length": data.length } : {}) } }, (res) => {
      let s = ""; res.setEncoding("utf8"); res.on("data", (c) => (s += c)); res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(s) }); } catch { resolve({ status: res.statusCode, json: null }); } });
    });
    req.on("timeout", () => req.destroy(new Error("逾時")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const healthy = async () => { try { const r = await request("GET", "/health"); return r.json?.module === "desktop-gateway"; } catch { return false; } };

// ---- 沒在跑就叫起來 ----
if (!(await healthy())) {
  // 透過 wscript（ShellExecute，不繼承 handle）啟動，而不是直接 spawn node：
  // 直接 spawn 的話，常駐伺服器會繼承本程序的 stdout／stderr 管線；呼叫端（例如 dg-hidden.ps1 的 ReadToEnd）
  // 會一直等管線關閉，第一次叫起伺服器的那次呼叫就永遠卡住（2026-11-27 實測發現）。環境變數（含 DESKTOP_GATEWAY_PORT）照常傳下去。
  const [cmd, cmdArgs] = process.platform === "win32" ? ["wscript.exe", [path.join(root, "scripts", "start-gateway.vbs")]] : [process.execPath, [path.join(root, "src", "http-server.mjs")]];
  const child = spawn(cmd, cmdArgs, { cwd: root, detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  child.unref();
  const deadline = Date.now() + 15000;
  while (!(await healthy())) { if (Date.now() > deadline) die("共用的 desktop-gateway 叫不起來，請看 logs\\http-server.log", 3); await new Promise((r) => setTimeout(r, 100)); }
}

// ---- 送出動作 ----
const r = await request("POST", "/call", { owner, client: `dg-${caller}`, tool, args });
if (r.status !== 200 || !r.json) die(`錯誤（HTTP ${r.status}）：${JSON.stringify(r.json)}`, 3);
for (const c of r.json.content || []) {
  if (c.type === "text") console.log(c.text);
  else if (c.type === "image") {
    const dir = path.join(dataDir, "captures"); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${owner.split(":")[1].slice(0, 8)}-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(c.data, "base64"));
    console.log(`截圖：${file}`);
    // 只留最新 30 張
    const all = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of all.slice(30)) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
  }
}
process.exit(r.json.isError ? 1 : 0);
