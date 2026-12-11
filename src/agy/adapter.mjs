// Antigravity CLI（agy）轉接器（2026-11-23，使用者 local-hub #91）。
// - 對話清單：%USERPROFILE%\.gemini\antigravity-cli\brain\<id>\.system_generated\logs\transcript.jsonl（純文字 JSONL；
//   conversations\<id>.pb 是加密的，不讀）。標題取第一則使用者訊息。
// - 送訊：agy --print <訊息> --conversation <id>（不互動、回覆印在 stdout）。同一個對話一次只送一則（排隊）。
//   實測：從 Node spawn 中文正常、續接時模型記得之前的往來；從 Git Bash 傳參數會壞掉（不要經過 bash）。
// - 新對話的工作資料夾：C:\Projects\HubInbox\agy（附件也放這裡）；可用 app-config 的 agyWorkdir 改。
// - 只讀 Antigravity 的檔案，不改。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { agyExePath, workRoot } from "../platform.mjs";

export const AGY_HOME = process.env.AGY_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli");
const exePath = agyExePath;
export const AGY_WORKDIR = path.join(workRoot(), "HubInbox", "agy");

// 資料夾：CLI（可以送訊）＋ IDE（只能看；從 CLI 送進 IDE 的對話沒驗證過，也可能和開著的 IDE 衝突）
const ROOTS = () => [
  { dir: AGY_HOME, sendable: true },
  ...(process.env.AGY_HOME ? [] : [path.join(os.homedir(), ".gemini", "antigravity"), path.join(os.homedir(), ".gemini", "antigravity-ide")].map((dir) => ({ dir, sendable: false }))),
];
const fileIn = (root, id) => path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");

// Short-lived inference jobs still cause agy to create a local transcript.  Keep
// their ids out of the managed-conversation catalog even if its cleanup command
// has to be retried later (for example after a process crash).
let hiddenFile = null;
let hiddenIds = new Map();
function loadHidden() {
  if (!hiddenFile) return;
  try {
    const raw = JSON.parse(fs.readFileSync(hiddenFile, "utf8"));
    hiddenIds = new Map(Object.entries(raw || {}).filter(([, until]) => Number(until) > Date.now()));
  } catch { hiddenIds = new Map(); }
}
function saveHidden() {
  if (!hiddenFile) return;
  const value = Object.fromEntries(hiddenIds);
  try { fs.writeFileSync(hiddenFile + ".tmp", JSON.stringify(value, null, 2)); fs.renameSync(hiddenFile + ".tmp", hiddenFile); } catch {}
}
export function configureAgyHiddenStore(file) {
  hiddenFile = file;
  loadHidden();
}
// 臨時推論對話（ephemeral.mjs 開的）永久隱藏：以前只隱藏 7 天，到期就又出現在清單（2026-12-10 使用者）。
// 另以標題前綴辨識（EPHEMERAL_TITLE），即使隱藏表遺失、或對話不是這次平台開的也不會列出。
export const EPHEMERAL_TITLE = /^你是 local-hub 的一次性無狀態推論/;
export function hideAgyConversation(id, { ttlMs = 10 * 365 * 24 * 60 * 60 * 1000 } = {}) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return;
  hiddenIds.set(String(id), Date.now() + ttlMs);
  for (const [key, until] of hiddenIds) if (Number(until) <= Date.now()) hiddenIds.delete(key);
  saveHidden();
  cache.at = 0;
}

export function transcriptFile(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  for (const r of ROOTS()) { const f = fileIn(r.dir, id); if (fs.existsSync(f)) return f; }
  return null;
}
export const agySendable = (id) => agyCatalog().find((t) => t.id === id)?.sendable === true;

// 使用者訊息外面包著 <USER_REQUEST>…</USER_REQUEST><ADDITIONAL_METADATA>…：只取請求本文
export function userRequestText(content) {
  const m = String(content || "").match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : String(content || "")).trim();
}

let cache = { at: 0, list: [] };
export function agyCatalog() {
  if (Date.now() - cache.at < 30000) return cache.list;
  const out = [];
  const seen = new Set();
  for (const root of ROOTS()) {
  let dirs = []; try { dirs = fs.readdirSync(path.join(root.dir, "brain")); } catch {}
  for (const id of dirs) {
    if (seen.has(id) || !/^[0-9a-f-]{36}$/.test(id)) continue;
    if (Number(hiddenIds.get(id)) > Date.now()) continue;
    const f = fileIn(root.dir, id); if (!fs.existsSync(f)) continue;
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (!st.size) continue;
    let title = null, sub = true;
    try {
      const fd = fs.openSync(f, "r"); const buf = Buffer.alloc(Math.min(st.size, 16384)); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      for (const line of buf.toString("utf8").split("\n")) {
        try { const o = JSON.parse(line); if (o.type === "USER_INPUT") { sub = o.source !== "USER_EXPLICIT"; title = userRequestText(o.content).replace(/ ⏎ /g, "\n").replace(/^\[local-hub #\d+\]【[^】]*】\s*/, "").trim().split("\n")[0].slice(0, 40); break; } } catch {}
      }
    } catch {}
    if (title && EPHEMERAL_TITLE.test(title)) continue; // 臨時推論對話不列
    if (sub) continue; // 子代理（由另一個 Antigravity 對話派出去的）不列
    seen.add(id);
    out.push({ id, title: title || id.slice(0, 8), lastActivityAt: st.mtime.toISOString(), sendable: root.sendable });
  }
  }
  cache = { at: Date.now(), list: out.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)) };
  return cache.list;
}

// 經平台送訊時沒人能按「允許」：使用者 2026-11-25 #271 決定全部自動允許（AGY_SKIP_PERMISSIONS=0 可關）
const PERM = process.env.AGY_SKIP_PERMISSIONS === "0" ? [] : ["--dangerously-skip-permissions"];

// 每個對話一條佇列：前一則送完才送下一則
const chains = new Map();
export const agyBusyIds = () => [...chains.keys()];
// 只追蹤平台以 agy --print 啟動的程序。IDE 內的原生背景 Agent 不在此列，不能假裝能強制停止。
const active = new Map();
// 每次停止都遞增版本；已排隊、但尚未開始的舊訊息看到版本不同就不會再啟動。
const stopEpoch = new Map();
export function agySend(id, text, { onUpdate = () => {}, workdir = AGY_WORKDIR, timeoutMinutes = 30, model = null } = {}) {
  const prev = chains.get(id) || Promise.resolve();
  const queuedEpoch = stopEpoch.get(id) || 0;
  let launched = null;
  const job = prev.catch(() => {}).then(() => new Promise((resolve) => {
    if ((stopEpoch.get(id) || 0) !== queuedEpoch) {
      return resolve({ status: "cancelled", detail: "使用者停止了先前排隊的 Antigravity 回合", via: "agy-print" });
    }
    fs.mkdirSync(workdir, { recursive: true });
    onUpdate({ status: "sending", via: "agy-print" });
    let out = "", err = "";
    const current = { child: null, cancelled: false, startedAt: new Date().toISOString() };
    launched = current;
    active.set(id, current);
    let p;
    try {
      p = spawn(exePath(), ["--print", text, "--conversation", id, "--print-timeout", `${timeoutMinutes}m`, ...(model ? ["--model", model] : []), ...PERM], { cwd: workdir, windowsHide: true });
      current.child = p;
    } catch (e) { return resolve({ status: "failed", detail: `無法啟動 agy：${e.message}`, via: "agy-print" }); }
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => resolve({ status: "failed", detail: `無法啟動 agy：${e.message}`, via: "agy-print" }));
    p.on("exit", (code) => {
      cache.at = 0; // 清單的最近活動要更新
      if (current.cancelled) resolve({ status: "cancelled", detail: "使用者停止了平台送出的 Antigravity 回合", via: "agy-print" });
      else if (code === 0 && out.trim()) resolve({ status: "replied", reply: out.trim(), via: "agy-print" });
      else resolve({ status: "failed", detail: (err.trim() || out.trim() || `agy 結束代碼 ${code}`).slice(0, 500), via: "agy-print" });
    });
  }));
  chains.set(id, job);
  job.finally(() => { if (chains.get(id) === job) chains.delete(id); if (active.get(id) === launched) active.delete(id); });
  return job.then((r) => { onUpdate(r); return r; });
}
export const agyBusy = (id) => chains.has(id);
export function agyInterrupt(id) {
  const current = active.get(id);
  const queued = chains.has(id);
  if (!current?.child && !queued) return { ok: false, reason: "沒有平台啟動中的 Antigravity 回合；IDE 裡的原生背景 Agent 無法由平台強制停止" };
  stopEpoch.set(id, (stopEpoch.get(id) || 0) + 1);
  if (!current?.child) return { ok: true, queued: true };
  current.cancelled = true;
  try { current.child.kill(); return { ok: true, startedAt: current.startedAt }; }
  catch (e) { return { ok: false, reason: `停止失敗：${e.message}` }; }
}

// 建立新的 Antigravity 對話（2026-11-24 使用者）：agy --print <訊息> --output-format json（不帶 --conversation 就是新對話）。
// 實測：回傳 {"conversation_id", "status", "response", …}。回合可能跑很久，所以一看到新的 brain 資料夾就先回傳 id，
// 回合在背景繼續（期間 agyBusy(id) 為 true，之後的訊息排在它後面）。
export function agyCreate(text, { onUpdate = () => {}, workdir = AGY_WORKDIR, timeoutMinutes = 30, idWaitMs = 60000, model = null } = {}) {
  const brain = path.join(AGY_HOME, "brain");
  const before = new Set((() => { try { return fs.readdirSync(brain); } catch { return []; } })());
  fs.mkdirSync(workdir, { recursive: true });
  let out = "", err = "", exitInfo = null, p;
  try { p = spawn(exePath(), ["--print", text, "--output-format", "json", "--print-timeout", `${timeoutMinutes}m`, ...(model ? ["--model", model] : []), ...PERM], { cwd: workdir, windowsHide: true }); }
  catch (e) { return Promise.resolve({ ok: false, detail: `無法啟動 agy：${e.message}` }); }
  const done = new Promise((resolve) => {
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { exitInfo = { code: -1 }; resolve({ status: "failed", detail: `無法啟動 agy：${e.message}`, via: "agy-print" }); });
    p.on("exit", (code) => {
      exitInfo = { code }; cache.at = 0;
      let j = null; try { j = JSON.parse(out.trim()); } catch {}
      if (code === 0 && j && j.status === "SUCCESS") resolve({ status: "replied", reply: String(j.response || "").trim(), conversationId: j.conversation_id, via: "agy-print" });
      else resolve({ status: "failed", detail: (j?.error || err.trim() || out.trim() || `agy 結束代碼 ${code}`).toString().slice(0, 500), conversationId: j?.conversation_id || null, via: "agy-print" });
    });
  });
  return new Promise(async (resolve) => {
    const end = Date.now() + idWaitMs;
    let id = null;
    while (!id && Date.now() < end) {
      try { id = fs.readdirSync(brain).find((d) => !before.has(d) && /^[0-9a-f-]{36}$/.test(d)) || null; } catch {}
      if (id || exitInfo) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!id && exitInfo) id = (await done).conversationId || null;
    if (!id) { try { p.kill(); } catch {} return resolve({ ok: false, detail: "agy 啟動後 60 秒內沒有建立新對話" }); }
    const job = done.then((r) => { onUpdate(r); return r; });
    chains.set(id, job);
    job.finally(() => { if (chains.get(id) === job) chains.delete(id); });
    cache.at = 0;
    onUpdate({ status: "sending", via: "agy-print" });
    resolve({ ok: true, id, done: job });
  });
}

// 可選模型（2026-11-25 使用者：新 Antigravity 對話可選模型）：agy models 輸出「id<TAB>名稱」，快取 1 小時
let modelsCache = { at: 0, list: null };
export function agyModels() {
  if (modelsCache.list && Date.now() - modelsCache.at < 3600000) return Promise.resolve(modelsCache.list);
  return new Promise((resolve) => {
    let out = "", p;
    try { p = spawn(exePath(), ["models"], { windowsHide: true }); } catch { return resolve(modelsCache.list || []); }
    const t = setTimeout(() => { try { p.kill(); } catch {} }, 60000);
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => { clearTimeout(t); resolve(modelsCache.list || []); });
    p.on("exit", () => {
      clearTimeout(t);
      const list = out.split(/\r?\n/).map((l) => l.split("\t")).filter((x) => x.length >= 2 && /^[\w.-]+$/.test(x[0].trim())).map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
      if (list.length) modelsCache = { at: Date.now(), list };
      resolve(list.length ? list : modelsCache.list || []);
    });
  });
}
