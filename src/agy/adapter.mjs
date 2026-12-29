// Antigravity CLI（agy）轉接器（2026-11-23，使用者 local-hub #91）。
// - 對話清單：%USERPROFILE%\.gemini\antigravity-cli\brain\<id>\.system_generated\logs\transcript.jsonl（純文字 JSONL；
//   conversations\<id>.pb 是加密的，不讀）。標題取第一則使用者訊息。
// - 送訊：agy --print <訊息> --conversation <id>（不互動、回覆印在 stdout）。同一個對話一次只送一則（排隊）。
//   實測：從 Node spawn 中文正常、續接時模型記得之前的往來；從 Git Bash 傳參數會壞掉（不要經過 bash）。
// - 新對話的工作資料夾：<工作根目錄>\HubInbox\agy（附件也放這裡）；可用 app-config 的 agyWorkdir 改。
// - 只讀 Antigravity 的檔案，不改。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { agyExePath, workRoot, sharedDir } from "../platform.mjs";
import { hubCliPath } from "../paths.mjs";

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
  successorFile = path.join(path.dirname(file), "agy-successors.json");
  successorCache = { mtime: -1, at: 0, map: {} }; // 換檔案就不沿用舊快取
}

// 接續對話（使用者 #3238，「像換模型一樣」）：舊對話的圖片載入超過上限等無法再用時，App 裡的同一個項目背後改接新的 agy 對話。
// data/agy-successors.json：{ "<舊對話 id>": "<新對話 id>" }。App 清單只留舊項目（不顯示新對話）；送訊與中斷一律走鏈尾的新對話；
// 時間軸把舊紀錄與新紀錄接在一起（中間自動出現「紀錄來源改變」）。
let successorFile = null;
let successorCache = { mtime: -1, at: 0, map: {} };
function successors() {
  if (!successorFile) return {};
  if (Date.now() - successorCache.at < 1000) return successorCache.map;
  let map = successorCache.map, mtime = successorCache.mtime;
  try { const st = fs.statSync(successorFile); if (st.mtimeMs !== mtime) { map = JSON.parse(fs.readFileSync(successorFile, "utf8")) || {}; mtime = st.mtimeMs; } }
  catch { map = {}; mtime = -1; }
  successorCache = { mtime, at: Date.now(), map };
  return map;
}
// 從項目 id 往後走到鏈尾（最多 64 層，防循環）
export function agyChain(id) {
  const map = successors(); const out = [String(id)];
  while (map[out[out.length - 1]] && out.length < 64 && !out.includes(map[out[out.length - 1]])) out.push(String(map[out[out.length - 1]]));
  return out;
}
export const resolveAgyId = (id) => { const c = agyChain(id); return c[c.length - 1]; };
// 反向：接手的新對話 → 原本的項目 id（App、永久編號、傳檔、受控工作都認項目 id）
export function agyEntryId(id) {
  const map = successors(); let cur = String(id);
  for (let i = 0; i < 64; i++) { const prev = Object.keys(map).find((k) => map[k] === cur); if (!prev) return cur; cur = prev; }
  return cur;
}
// agy 子程序的環境：帶它自己的永久編號（desktop-gateway 用來認身分），並拿掉繼承來的其他 AI 身分。
// 2026-12-17 使用者 #3524／#144：以前 agy 繼承啟動平台的那個 Claude 對話的 CLAUDE_CODE_SESSION_ID，等於借 Claude 的身分操作電腦。
export function agyEnv(id, base = process.env) {
  const env = { ...base };
  delete env.CLAUDE_CODE_SESSION_ID; delete env.CODEX_THREAD_ID; delete env.LOCAL_HUB_AGY_ID;
  if (!id) return { ...env, LOCAL_HUB_AGY_ID: "new" };
  const entry = agyEntryId(String(id));
  let permanent = null;
  try {
    const ids = JSON.parse(fs.readFileSync(path.join(path.dirname(successorFile), "conversation-ids.json"), "utf8")).ids || {};
    permanent = Object.keys(ids).find((k) => ids[k].target === `agy:${entry}`) || null;
  } catch {}
  return { ...env, LOCAL_HUB_AGY_ID: permanent || entry.slice(0, 8) };
}
export const agyCanonical = (ref) => { const s = String(ref ?? ""); return s.startsWith("agy:") ? "agy:" + agyEntryId(s.slice(4)) : s; };
export function setAgySuccessor(oldId, newId) {
  if (!successorFile) throw new Error("successor store not configured");
  if (!/^[0-9a-f-]{36}$/.test(oldId) || !/^[0-9a-f-]{36}$/.test(newId) || oldId === newId) throw new Error("bad id");
  const m = { ...successors(), [oldId]: newId };
  fs.writeFileSync(successorFile + ".tmp", JSON.stringify(m, null, 2)); fs.renameSync(successorFile + ".tmp", successorFile);
  successorCache.at = 0; cache.at = 0;
}
// 臨時推論對話（ephemeral.mjs 開的）永久隱藏：以前只隱藏 7 天，到期就又出現在清單（2026-12-10 使用者 #2131）。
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
const headMemo = new Map(); // 檔案路徑 → { key: mtime:size, title, sub }；檔案沒變就不用再開檔讀開頭（CPU 取樣：agyCatalog←open 約 0.6 秒／20 秒）
// 這次清單沒列出的對話與原因（排查忽隱忽現用，使用者 #4246）
export const agySkipReasons = new Map();
export function agyCatalog() {
  if (Date.now() - cache.at < 30000) return cache.list;
  agySkipReasons.clear();
  const out = [];
  const seen = new Set();
  for (const root of ROOTS()) {
  let dirs = []; try { dirs = fs.readdirSync(path.join(root.dir, "brain")); } catch {}
  for (const id of dirs) {
    if (seen.has(id) || !/^[0-9a-f-]{36}$/.test(id)) continue;
    if (Number(hiddenIds.get(id)) > Date.now()) { agySkipReasons.set(id, "已隱藏"); continue; }
    const f = fileIn(root.dir, id);
    // agy 回合進行中會重寫紀錄檔，瞬間讀到不存在或 0 位元組：沿用上一次的項目，不要讓對話在清單裡忽隱忽現（使用者 #4233）
    const prev = () => { const p = cache.list.find((x) => x.id === id); if (p) { seen.add(id); out.push(p); } };
    let st; try { st = fs.statSync(f); } catch (e) { agySkipReasons.set(id, `讀不到檔案（${e.code || e.message}）`); prev(); continue; }
    if (!st.size) { agySkipReasons.set(id, "檔案 0 位元組"); prev(); continue; }
    let title = null, sub = true;
    const memoKey = `${st.mtimeMs}:${st.size}`; const memo = headMemo.get(f);
    if (memo && memo.key === memoKey) { title = memo.title; sub = memo.sub; } else try {
      const fd = fs.openSync(f, "r"); const buf = Buffer.alloc(Math.min(st.size, 16384)); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      for (const line of buf.toString("utf8").split("\n")) {
        try { const o = JSON.parse(line); if (o.type === "USER_INPUT") { sub = o.source !== "USER_EXPLICIT"; title = userRequestText(o.content).replace(/ ⏎ /g, "\n").replace(/^\[local-hub #\d+\]【[^】]*】\s*/, "").trim().split("\n")[0].slice(0, 40); break; } } catch {}
      }
    } catch {}
    // 開頭還沒讀到第一則使用者訊息（檔案正被重寫）：不當成子代理藏起來，也不記住這次結果，沿用上一次的項目
    if (title === null) { agySkipReasons.set(id, `開頭讀不到使用者訊息（${st.size} 位元組）`); headMemo.delete(f); prev(); continue; }
    headMemo.set(f, { key: memoKey, title, sub });
    if (title && EPHEMERAL_TITLE.test(title)) { agySkipReasons.set(id, "臨時推論對話"); continue; } // 臨時推論對話不列
    if (sub) { agySkipReasons.set(id, "判定為子代理"); continue; } // 子代理（由另一個 Antigravity 對話派出去的）不列
    seen.add(id);
    out.push({ id, title: title || id.slice(0, 8), lastActivityAt: st.mtime.toISOString(), sendable: root.sendable });
  }
  }
  // 接續對話：新對話不單獨列出，最近活動算進舊項目
  const map = successors();
  for (const oldId of Object.keys(map)) {
    const chain = agyChain(oldId); const head = out.find((t) => t.id === oldId); if (!head) continue;
    for (const nid of chain.slice(1)) { const i = out.findIndex((t) => t.id === nid); if (i >= 0) { if (out[i].lastActivityAt > head.lastActivityAt) head.lastActivityAt = out[i].lastActivityAt; out.splice(i, 1); } }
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
export function agySend(entryId, text, { onUpdate = () => {}, workdir = AGY_WORKDIR, timeoutMinutes = 30, model = null, onModelFallback = null } = {}) {
  const id = resolveAgyId(entryId); // 項目已接到新對話就送給新對話
  const prev = chains.get(id) || Promise.resolve();
  const queuedEpoch = stopEpoch.get(id) || 0;
  let launched = null;
  const job = prev.catch(() => {}).then(() => {
    if ((stopEpoch.get(id) || 0) !== queuedEpoch) return { status: "cancelled", detail: "使用者停止了先前排隊的 Antigravity 回合", via: "agy-print" };
    if (resolveAgyId(entryId) !== id) return { redirect: true }; // 排隊期間已換新對話
    onUpdate({ status: "sending", via: "agy-print" });
    return sendOnce(id, text, { workdir, timeoutMinutes, model }, (c) => { launched = c; });
  });
  chains.set(id, job);
  job.finally(() => { if (chains.get(id) === job) chains.delete(id); if (active.get(id) === launched) active.delete(id); });
  return job.then(async (r) => {
    if (r.redirect) return agySend(entryId, text, { onUpdate, workdir, timeoutMinutes, model, onModelFallback });
    if (r.status === "failed" && AGY_MODEL_ERR_RE.test(r.detail || "")) {
      r = await agyFallbackModel(entryId, id, text, { workdir, timeoutMinutes, model, onUpdate, onModelFallback }, r);
    }
    if (r.status === "failed" && AGY_DEAD_RE.test(r.detail || "")) {
      onUpdate({ status: "sending", via: "agy-print", detail: "原本的對話已無法繼續，平台正在自動換新並接手" });
      r = await agyRecover(entryId, id, text, { workdir, timeoutMinutes, model }, r);
    }
    onUpdate(r);
    if (r.status === "replied") setTimeout(() => { try { agyMaybePrevent(entryId, id, { workdir, timeoutMinutes, model }); } catch {} }, 1500).unref?.();
    return r;
  });
}
function sendOnce(id, text, { workdir = AGY_WORKDIR, timeoutMinutes = 30, model = null } = {}, onLaunch = () => {}) {
  return new Promise((resolve) => {
    fs.mkdirSync(workdir, { recursive: true });
    let out = "", err = "";
    const current = { child: null, cancelled: false, startedAt: new Date().toISOString() };
    onLaunch(current);
    active.set(id, current);
    let p;
    try {
      p = spawn(exePath(), ["--print", text, "--conversation", id, "--print-timeout", `${timeoutMinutes}m`, ...(model ? ["--model", model] : []), ...PERM], { cwd: workdir, windowsHide: true, env: agyEnv(id) });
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
  }).finally(() => { active.delete(id); });
}
// 對話本身壞死（重送多少次都一樣）時自動換新並接手（使用者 #3366：以前要有人發現、手動開新對話再手動接上）。
// 只認確定不會自己好的錯誤；額度用完、斷線、逾時不換。
export const AGY_DEAD_RE = /mediaresolve|inline media budget|request media exceeds/i;
// 模型不存在或已下線（還沒進執行就失敗，重送無副作用；使用者 #5635）：
// 例：unknown model key MODEL_PLACEHOLDER_M532: model not found / invalid model selection (--model "..."): model ... is not recognized
export const AGY_MODEL_ERR_RE = /unknown model key|model not found|invalid model selection|not recognized as a known model/i;

const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3 };
const modelEffort = (id) => {
  const m = String(id || "").toLowerCase().match(/(?:^|[-_. ])(xhigh|high|medium|low)(?:$|\b)/);
  return m ? m[1] : null;
};
const isExpensiveModel = (id) => /opus|xhigh/i.test(String(id || ""));
const modelFamily = (id) => {
  const m = String(id || "").toLowerCase();
  if (/orchestrator/.test(m)) return { broad: "orchestrator", sub: "orchestrator" };
  if (/claude/.test(m)) return { broad: "claude", sub: /opus/.test(m) ? "claude-opus" : /sonnet/.test(m) ? "claude-sonnet" : /haiku/.test(m) ? "claude-haiku" : "claude" };
  if (/gemini/.test(m)) {
    const sub = ["neon", "carbon", "helium", "hydrogen", "pro", "flash"].find((k) => m.includes(k));
    return { broad: "gemini", sub: sub ? `gemini-${sub}` : "gemini" };
  }
  return { broad: m.split(/[-_.]/)[0] || "other", sub: m.split(/[-_.]/)[0] || "other" };
};

// 模型失效時挑最接近的適合模型（使用者 #5635）：
// 1. 原模型還在最新清單裡（瞬間認不到）→ 原模型重試一次（same: true）。
// 2. 原模型已下線 → 找同家族＋最接近檔位；原非昂貴模型時絕不擅自升到 Opus／XHigh。
// 3. 原為預設模型（空值）→ 選中階 Gemini Medium，不擅自升貴模型。
export function pickClosestAgyModel(oldModel, list) {
  const items = Array.isArray(list) ? list.filter((x) => x && x.id) : [];
  if (!items.length) return null;
  const old = String(oldModel || "").trim();
  if (old) {
    const exact = items.find((x) => x.id === old);
    if (exact) return { id: exact.id, name: exact.name || exact.id, same: true };
    const allowExpensive = isExpensiveModel(old);
    const pool = allowExpensive ? items : items.filter((x) => !isExpensiveModel(x.id));
    const candidates = pool.length ? pool : items;
    const oldFam = modelFamily(old);
    const oldEff = modelEffort(old);
    const oldRank = oldEff != null ? EFFORT_RANK[oldEff] : 1;
    const score = (x) => {
      const fam = modelFamily(x.id);
      const eff = modelEffort(x.id);
      const rank = eff != null ? EFFORT_RANK[eff] : 1;
      const famScore = fam.sub === oldFam.sub ? 300 : fam.broad === oldFam.broad ? 200 : fam.broad === "gemini" ? 50 : 0;
      const dist = Math.abs(rank - oldRank);
      const effScore = (10 - dist * 3) + (rank <= oldRank ? 1 : 0);
      return famScore + effScore;
    };
    const best = [...candidates].sort((a, b) => score(b) - score(a))[0];
    return { id: best.id, name: best.name || best.id, same: false };
  }
  // 預設模型失效：優先非 orchestrator 的 Gemini Medium，再退 Gemini Low → 其他中低階非昂貴模型
  const nonExp = items.filter((x) => !isExpensiveModel(x.id));
  const pick = nonExp.find((x) => /gemini/i.test(x.id) && !/orchestrator/i.test(x.id) && modelEffort(x.id) === "medium")
    || nonExp.find((x) => /gemini/i.test(x.id) && !/orchestrator/i.test(x.id) && modelEffort(x.id) === "low")
    || nonExp.find((x) => !/orchestrator/i.test(x.id) && ["medium", "low"].includes(modelEffort(x.id)))
    || nonExp[0]
    || items[0];
  return { id: pick.id, name: pick.name || pick.id, same: false };
}

export async function agyFallbackModel(entryId, id, text, opts, failure, { send = sendOnce, fetchModels = agyModels } = {}) {
  let list = [];
  try { list = await fetchModels({ force: true }); } catch {}
  const picked = pickClosestAgyModel(opts.model, list);
  if (!picked) return failure;
  opts.onUpdate?.({ status: "sending", via: "agy-print", detail: picked.same ? `原模型 ${picked.id} 短暫未就緒，正在重試一次` : `原模型失效，正在改用 ${picked.name} 重試一次` });
  const r2 = await send(id, text, { workdir: opts.workdir, timeoutMinutes: opts.timeoutMinutes, model: picked.id });
  if (r2.status === "replied") {
    if (!picked.same) {
      try { opts.onModelFallback?.({ entryId: agyEntryId(entryId), oldModel: opts.model || null, newModel: picked.id, newModelName: picked.name }); } catch {}
    }
    return r2;
  }
  return { ...r2, detail: `${failure.detail}（已自動嘗試改用 ${picked.id} 重送一次仍失敗：${r2.detail}）` };
}
const recovering = new Map(); // 壞掉的對話 id → 換新中的 Promise（同時進來的訊息等同一次）
const recoveredAt = new Map(); // 項目 id → 上次自動換新時間（避免新對話也失敗時一直開新的）
let recoveryHook = null; // app-api 掛上：換完（或換不成）通知使用者
let memoryFileFor = null; // app-api 掛上：項目 id → 專案記憶檔路徑
export function setAgyRecoveryHooks({ notify = null, memoryFile = null } = {}) { recoveryHook = notify; memoryFileFor = memoryFile; }
const notifyRecovery = (info) => { try { recoveryHook?.(info); } catch {} };

function readTail(file, maxBytes) {
  try {
    const st = fs.statSync(file), len = Math.min(st.size, maxBytes), buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r"); try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
    const lines = buf.toString("utf8").split("\n"); if (len < st.size) lines.shift();
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// 上次整理（CHECKPOINT）之後累積的內嵌媒體位元組。實測：某個對話壞死時是 19.7 MiB（base64 後超過 24 MiB 上限）。
export function agyMediaLoad(id, { home = AGY_HOME } = {}) {
  let bytes = 0;
  for (const o of readTail(path.join(home, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"), 6 * 1024 * 1024)) {
    if (o.type === "CHECKPOINT") { bytes = 0; continue; }
    for (const m of Array.isArray(o.media) ? o.media : []) {
      try { bytes += fs.statSync(decodeURIComponent(String(m.uri || "").replace(/^file:\/\/\/?/, process.platform === "win32" ? "" : "/"))).size; } catch {}
    }
  }
  return bytes;
}
export const AGY_PREVENT_BYTES = 12 * 1024 * 1024;

// 最近的往來原文（純文字、不含圖片與工具輸出），由平台機械抽出，不花額度
export function agyRecentText(entryId, { max = 30 } = {}) {
  const out = [];
  for (const id of agyChain(entryId)) {
    const f = transcriptFile(id); if (!f) continue;
    for (const o of readTail(f, 3 * 1024 * 1024)) {
      const user = o.type === "USER_INPUT";
      if (!user && !(o.type === "PLANNER_RESPONSE" && !(o.tool_calls || []).length)) continue;
      const t = (user ? userRequestText(o.content) : String(o.content || "")).trim();
      if (t) out.push(`## ${user ? "收到" : "你的回覆"}　${o.created_at || ""}\n${t.slice(0, 1500)}`);
    }
  }
  return out.slice(-max).join("\n\n");
}
const notesDir = () => path.join(path.dirname(successorFile), "agy-notes");
export const agyNotesFile = (entryId) => path.join(notesDir(), `${entryId}.md`);

export function agyHandoffPrompt(entryId, oldId, text, nonce = "") {
  fs.mkdirSync(notesDir(), { recursive: true });
  const recent = path.join(notesDir(), `${entryId}-recent.md`);
  fs.writeFileSync(recent, agyRecentText(entryId) || "（抽不到最近的往來，請看完整舊紀錄）");
  let memory = null; try { memory = memoryFileFor?.(entryId) || null; } catch {}
  const notes = agyNotesFile(entryId);
  return `${text || "（目前沒有待處理的訊息，讀完交接內容後用一句話回報你理解的目前進度即可，不要開始新工作。）"}

----
【平台自動交接 ${nonce}】你接手一個 Antigravity 對話（原本的對話已滿或無法繼續），使用者看到的還是同一個對話（id：agy:${entryId}）。上面是${text ? "剛才沒送到的訊息" : "平台給你的指示"}。
先依序讀這些再動手：
1. 長期記憶：${memory || path.join(sharedDir(), "專案與負責對話.md") + "（找到你負責的專案與它的記憶）"}
2. 工作筆記（做到哪、還欠什麼）：${notes}${fs.existsSync(notes) ? "" : "（還沒有，請由你建立）"}
3. 最近往來原文：${recent}
4. 完整舊紀錄（很大，只在需要查細節時搜尋，不要整份讀）：${transcriptFile(oldId) || oldId}
規則：
- 直接接著做，做完照常回報，不必先問使用者要不要繼續。
- 沒送到的訊息可能已經做了一半：先查檔案、git、受控工作，做過的不要重做。
- 每完成一件事就更新工作筆記（目標、做到哪、還欠什麼、答應過使用者什麼，保持一頁內）。
- 絕對不要把圖片載入對話（會再塞爆）。要看圖一律用 node ${hubCliPath()} ephemeral --image <路徑>。`;
}
export async function agyRecover(entryId, deadId, text, opts, failure, { create = agyCreate, resend = agySend, now = Date.now } = {}) {
  if (resolveAgyId(entryId) !== deadId) return resend(entryId, text, opts); // 別則訊息已經換好了
  const busy = recovering.get(deadId);
  if (busy) { await busy; return resolveAgyId(entryId) !== deadId ? resend(entryId, text, opts) : failure; }
  const entry = agyEntryId(entryId);
  if (now() - (recoveredAt.get(entry) || 0) < 30 * 60000) { notifyRecovery({ entryId: entry, ok: false, detail: "剛換新過又壞掉" }); return { ...failure, detail: `${failure.detail}（30 分鐘內已自動換新過一次仍失敗，不再自動換，需要人查）` }; }
  let release; recovering.set(deadId, new Promise((r) => { release = r; }));
  let r;
  try {
    const nonce = crypto.randomUUID();
    r = await create(agyHandoffPrompt(entry, deadId, text, nonce), { workdir: opts.workdir, timeoutMinutes: opts.timeoutMinutes, model: opts.model, match: nonce });
    if (r.ok) { recoveredAt.set(entry, now()); setAgySuccessor(deadId, r.id); }
  } catch (e) { r = { ok: false, detail: e.message }; }
  finally { recovering.delete(deadId); release(); }
  if (!r.ok) { notifyRecovery({ entryId: entry, ok: false, detail: r.detail }); return { ...failure, detail: `${failure.detail}（自動換新對話失敗：${r.detail}）` }; }
  const out = await r.done;
  notifyRecovery(out.status === "replied" ? { entryId: entry, ok: true } : { entryId: entry, ok: false, detail: out.detail });
  return out.status === "replied" ? { ...out, reply: `（原本的對話已無法繼續，平台已自動換新並接手）\n${out.reply}` } : out;
}
// 預防：回合結束後量一下，快滿了就趁對話還活著時請它寫筆記再換。佔住這個對話的佇列，期間來的訊息等換完送新對話。
export function agyMaybePrevent(entryId, id, opts, { load = agyMediaLoad, send = sendOnce, create = agyCreate, now = Date.now } = {}) {
  if (resolveAgyId(entryId) !== id || chains.has(id) || recovering.has(id)) return null;
  const entry = agyEntryId(entryId);
  if (now() - (recoveredAt.get(entry) || 0) < 30 * 60000 || load(id) < AGY_PREVENT_BYTES) return null;
  recoveredAt.set(entry, now());
  const job = (async () => {
    fs.mkdirSync(notesDir(), { recursive: true });
    await send(id, `【平台例行訊息】這個對話快到 Antigravity 的圖片上限，等一下平台會換一個新對話接手。請現在只做一件事：把工作筆記寫到 ${agyNotesFile(entry)}（目標、做到哪、還欠什麼、答應過使用者什麼、重要檔案路徑，一頁內）。不要看圖、不要做其他工作。`, opts);
    const nonce = crypto.randomUUID();
    let r;
    try { r = await create(agyHandoffPrompt(entry, id, null, nonce), { workdir: opts.workdir, timeoutMinutes: opts.timeoutMinutes, model: opts.model, match: nonce }); }
    catch (e) { r = { ok: false, detail: e.message }; }
    if (!r.ok) { notifyRecovery({ entryId: entry, ok: false, detail: r.detail }); return r; }
    const out = await r.done;
    if (out.status === "replied") { setAgySuccessor(id, r.id); notifyRecovery({ entryId: entry, ok: true, preventive: true }); }
    else notifyRecovery({ entryId: entry, ok: false, detail: out.detail });
    return out;
  })();
  chains.set(id, job);
  job.catch(() => {}).finally(() => { if (chains.get(id) === job) chains.delete(id); });
  return job;
}
export const agyBusy = (id) => chains.has(resolveAgyId(id));
export function agyInterrupt(entryId) {
  const id = resolveAgyId(entryId);
  const current = active.get(id);
  const queued = chains.has(id);
  if (!current?.child && !queued) return { ok: false, reason: "沒有平台啟動中的 Antigravity 回合；IDE 裡的原生背景 Agent 無法由平台強制停止" };
  stopEpoch.set(id, (stopEpoch.get(id) || 0) + 1);
  if (!current?.child) return { ok: true, queued: true };
  current.cancelled = true;
  try { current.child.kill(); return { ok: true, startedAt: current.startedAt }; }
  catch (e) { return { ok: false, reason: `停止失敗：${e.message}` }; }
}

// 建立新的 Antigravity 對話（2026-11-24 使用者 #162）：agy --print <訊息> --output-format json（不帶 --conversation 就是新對話）。
// 實測：回傳 {"conversation_id", "status", "response", …}。回合可能跑很久，所以一看到新的 brain 資料夾就先回傳 id，
// 回合在背景繼續（期間 agyBusy(id) 為 true，之後的訊息排在它後面）。
export function agyCreate(text, { onUpdate = () => {}, workdir = AGY_WORKDIR, timeoutMinutes = 30, idWaitMs = 60000, model = null, match = null } = {}) {
  const isMine = (d) => { if (!match) return true; try { const fd = fs.openSync(fileIn(AGY_HOME, d), "r"); const buf = Buffer.alloc(65536); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd); return buf.toString("utf8", 0, n).includes(match); } catch { return false; } };
  const brain = path.join(AGY_HOME, "brain");
  const before = new Set((() => { try { return fs.readdirSync(brain); } catch { return []; } })());
  fs.mkdirSync(workdir, { recursive: true });
  let out = "", err = "", exitInfo = null, p;
  try { p = spawn(exePath(), ["--print", text, "--output-format", "json", "--print-timeout", `${timeoutMinutes}m`, ...(model ? ["--model", model] : []), ...PERM], { cwd: workdir, windowsHide: true, env: agyEnv(null) }); }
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
      try { id = fs.readdirSync(brain).find((d) => !before.has(d) && /^[0-9a-f-]{36}$/.test(d) && isMine(d)) || null; } catch {}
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

// 可選模型（2026-11-25 使用者 #260：新 Antigravity 對話可選模型）：agy models 輸出「id<TAB>名稱」，快取 1 小時
let modelsCache = { at: 0, list: null };
export function agyModels({ force = false } = {}) {
  if (!force && modelsCache.list && Date.now() - modelsCache.at < 3600000) return Promise.resolve(modelsCache.list);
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
