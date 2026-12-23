import { DatabaseSync } from "node:sqlite";
// Codex 轉接器（2026-11-19 實測結果，見 docs\ARCHITECTURE.md v0.8「Codex 實測結果」）：
// - 送訊：先用自己啟動的 `codex app-server`（stdio JSON-RPC）試 thread/resume；成功代表 App 沒在用這個 thread →
//   turn/start 送訊，等回合結束後結束 app-server、釋放寫入權。被拒（already has an active writer）代表 App 正在用 →
//   改用 `codex queue`，App 幾秒內會處理。
// - 讀回覆：唯讀 rollout（App 開不開都讀得到）。
// - 額度：account/rateLimits/read（即時）。
// 不修改 Codex 的任何檔案。
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WIN, findCodexUnix, codexHomeDir } from "../platform.mjs";
import { plainRollout } from "./rollout-file.mjs";

const CODEX_HOME = codexHomeDir();

export function findCodexExe() {
  if (!WIN) return findCodexUnix();
  const base = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  try {
    return fs.readdirSync(base).map((d) => path.join(base, d, "codex.exe")).filter((f) => fs.existsSync(f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
  } catch { return null; }
}

// 開一個 app-server 工作階段，用完要 close()
// 伺服器反向請求的拒絕方式（不核准、不代答）
function serverRequestReply(method) {
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") return { result: { decision: "decline" } };
  if (method === "execCommandApproval" || method === "applyPatchApproval") return { result: { decision: "denied" } };
  return { error: { code: -32000, message: "local-hub 不代替使用者處理這個請求" } };
}

export const BIG_LINE = 512 * 1024;
export function lineSplitter(onLine) {
  let parts = [];
  return (chunk) => {
    let s = String(chunk), i;
    while ((i = s.indexOf("\n")) >= 0) {
      parts.push(s.slice(0, i));
      const line = parts.length === 1 ? parts[0] : parts.join("");
      parts = []; s = s.slice(i + 1);
      onLine(line);
    }
    if (s) parts.push(s);
  };
}

export function openAppServer({ onNotification = () => {}, onServerRequest = () => {} } = {}) {
  const exe = findCodexExe();
  if (!exe) throw new Error("找不到 codex.exe");
  const child = spawn(exe, ["app-server"], { env: { ...process.env, CODEX_HOME }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let nextId = 1;
  const pending = new Map();
  // 逐行切：只在新進來的區塊找換行（舊寫法每塊都從頭 indexOf 整個緩衝，幾 MB 的一行會變成平方時間，
  // 2026-12-21 停頓取樣第一名就是這裡）
  const splitter = lineSplitter((line) => {
      line = line.trim();
      if (!line) return;
      // 很大的回應（thread/resume 會帶回整段對話，可達幾十 MB）：平台只看有沒有錯，不整段解析，免得卡住整個平台
      if (line.length > BIG_LINE) { const head = line.slice(0, 300), id = head.match(/"id"\s*:\s*(\d+)/); if (id && !/"method"\s*:/.test(head) && /"result"\s*:/.test(head) && pending.has(Number(id[1]))) { pending.get(Number(id[1]))({ id: Number(id[1]), result: { skippedBytes: line.length } }); pending.delete(Number(id[1])); return; } }
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id != null && pending.has(m.id) && !m.method) { pending.get(m.id)(m); pending.delete(m.id); }
      else if (m.method) {
        // 伺服器反過來要求核准或輸入：平台不代替使用者核准。依各請求的格式拒絕，並通知呼叫端（記為需要使用者處理）。
        // 2026-11-20 依 Codex「整理對話職責」建議，改為依 schema（codex app-server generate-json-schema）分別回覆。
        if (m.id != null) {
          const reply = serverRequestReply(m.method);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...reply }) + "\n");
          onServerRequest(m, reply);
        } else onNotification(m);
      }
  });
  child.stdout.setEncoding("utf8"); // 多位元組字元跨區塊時不會被切壞
  child.stdout.on("data", (d) => splitter(d));
  child.stderr.on("data", () => {});
  const call = (method, params, ms = 30000) => new Promise((resolve) => {
    const id = nextId++;
    const t = setTimeout(() => { pending.delete(id); resolve({ error: { message: `逾時：${method}` } }); }, ms);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const init = (async () => {
    const r = await call("initialize", { clientInfo: { name: "local-hub", version: "0.3.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
    return r;
  })();
  const exited = new Promise((r) => child.on("exit", r));
  return { call: async (m, p, ms) => { await init; return call(m, p, ms); }, exited,
    close: () => { try { child.stdin.end(); } catch {} const t = setTimeout(() => { try { child.kill(); } catch {} }, 3000); return exited.then(() => clearTimeout(t)); } };
}

// 每次查詢要開一個 app-server 程序，所以結果共用 60 秒（App、狀態頁、/api/v1 一起用）
let rlCache = { at: 0, p: null };
export function rateLimits() {
  if (rlCache.p && Date.now() - rlCache.at < 60000) return rlCache.p;
  rlCache = { at: Date.now(), p: readRateLimits() };
  rlCache.p.catch(() => { rlCache = { at: 0, p: null }; });
  return rlCache.p;
}

// Codex App 官方 app-server 的模型清單；不從設定檔猜模型名稱，避免 App 更新後顯示已下架的選項。
let modelCache = { at: 0, items: [] };
export async function codexModels() {
  if (modelCache.items.length && Date.now() - modelCache.at < 3600000) return modelCache.items;
  const s = openAppServer();
  try {
    const r = await s.call("model/list", { limit: 100 });
    const items = (r.result?.data || []).filter((m) => !m.hidden && m.id).map((m) => ({ id: m.id, name: m.displayName || m.id, description: m.description || "", defaultEffort: m.defaultReasoningEffort || null, efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort).filter(Boolean) }));
    if (items.length) modelCache = { at: Date.now(), items };
    return items.length ? items : modelCache.items;
  } finally { await s.close(); }
}

// 只在平台取得該 thread 的 writer 時設定模型。Codex 桌面 App 正開著時 app-server 會拒絕，
// 此時不能繞過 App 寫入，交由使用者在桌面 App 自己切換。
export async function codexSetModel(threadId, model) {
  model = String(model || "").trim();
  if (!model) return { ok: false, code: 400, error: "需要 model" };
  const models = await codexModels();
  if (models.length && !models.some((m) => m.id === model)) return { ok: false, code: 400, error: `沒有這個 Codex 模型：${model}` };
  const s = openAppServer();
  try {
    const r = await s.call("thread/resume", { threadId, model });
    if (r.error) return { ok: false, code: /active writer/i.test(r.error.message || "") ? 409 : 502, error: /active writer/i.test(r.error.message || "") ? "這個 Codex 對話正在桌面 App 使用中；請在桌面 App 切換，或關閉該對話後再從平台切換" : `切換模型失敗：${r.error.message}` };
    return { ok: true, model };
  } finally { await s.close(); }
}

// 建新的 Codex 對話（建立專案時用，使用者 #4213）：thread/start 指定工作資料夾，再取名；第一則訊息照一般送訊流程送
export async function codexCreateThread({ cwd, name }, { open = openAppServer } = {}) {
  const s = open();
  try {
    const r = await s.call("thread/start", { cwd }, 60000);
    if (r.error) return { ok: false, error: `thread/start 失敗：${r.error.message}` };
    const threadId = r.result?.thread?.id;
    if (!threadId) return { ok: false, error: "thread/start 沒有回傳 thread id" };
    if (name) { const n = await s.call("thread/name/set", { threadId, name }); if (n.error) return { ok: true, threadId, warning: `取名失敗：${n.error.message}` }; }
    return { ok: true, threadId };
  } finally { await s.close(); }
}

// 推理強度沒有 thread 層的設定 API，是 turn/start 的參數（這一輪與之後的回合）。
// 這裡只檢查能不能設；值由平台記住，下一次平台送訊時帶上。平台自己的回合在跑時不必探測 writer。
export async function codexCheckEffort(threadId, effort, model = null, { models = codexModels, open = openAppServer } = {}) {
  const list = await models();
  const known = model ? list.find((m) => m.id === model)?.efforts : [...new Set(list.flatMap((m) => m.efforts || []))];
  if (!effort || (known?.length && !known.includes(effort))) return { ok: false, code: 400, error: `這個 Codex 模型不支援推理強度：${effort || "（空）"}` };
  if (codexActive.has(threadId)) return { ok: true };
  const s = open();
  try {
    const r = await s.call("thread/resume", { threadId });
    if (r.error) return /active writer/i.test(r.error.message || "") ? { ok: false, code: 409, error: "這個 Codex 對話正在桌面 App 使用中；請在桌面 App 切換，或關閉該對話後再從平台切換" } : { ok: false, code: 502, error: `切換推理強度失敗：${r.error.message}` };
    return { ok: true };
  } finally { await s.close(); }
}

async function readRateLimits() {
  const s = openAppServer();
  try { const r = await s.call("account/rateLimits/read", {}); return r.error ? { error: r.error.message } : r.result; }
  finally { s.close(); }
}

// 找到的原始檔路徑記起來：每次都遞迴掃整個 sessions 樹會霸占事件迴圈（CPU 取樣：walk←readdir 約 0.7 秒）
const rolloutFound = new Map();
// 這個 Codex 對話在本機有沒有紀錄檔（只看檔名，不解壓）：給傳訊前檢查用，避免寄給打錯或不存在的 id 卻顯示已送達（2026-12-21 #3946）
export function codexThreadExists(threadId, root = path.join(CODEX_HOME, "sessions")) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(threadId))) return false;
  const hit = rolloutFound.get(threadId);
  if (hit && fs.existsSync(hit)) return true;
  const walk = (dir, depth) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of ents.sort((a, b) => b.name.localeCompare(a.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) { if (walk(p, depth + 1)) return true; }
      else if (e.isFile() && e.name.includes(threadId) && /\.jsonl(\.zst)?$/i.test(e.name)) { rolloutFound.set(threadId, p); return true; }
    }
    return false;
  };
  return walk(root, 0);
}

export function rolloutPath(threadId) {
  const hit = rolloutFound.get(threadId);
  if (hit && fs.existsSync(hit)) { const plain = plainRollout(hit); if (plain) return plain; }
  const root = path.join(CODEX_HOME, "sessions");
  const walk = (dir, depth) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of ents.sort((a, b) => b.name.localeCompare(a.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) { const f = walk(p, depth + 1); if (f) return f; }
      else if (e.isFile() && e.name.includes(threadId) && /\.jsonl(\.zst)?$/i.test(e.name)) { const plain = plainRollout(p); if (plain) { rolloutFound.set(threadId, p); return plain; } } // .zst 先解壓縮成快取的純文字檔
    }
    return null;
  };
  return walk(root, 0);
}

// rollout 裡 sinceIso 之後的助理訊息
export function codexRepliesSince(threadId, sinceIso) {
  const f = rolloutPath(threadId);
  if (!f) return [];
  const since = Date.parse(sinceIso || 0);
  const out = [];
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (Date.parse(o.timestamp) <= since) continue;
    const p = o.payload || {};
    if (p.type === "message" && p.role === "assistant") {
      const text = (p.content || []).map((c) => c.text || "").join("").trim();
      if (text) out.push({ at: o.timestamp, text, final: false });
    }
    if (p.type === "task_complete" && out.length) out[out.length - 1].final = true;
  }
  return out;
}

function queueSend(threadId, text) {
  return new Promise((resolve) => {
    const exe = findCodexExe();
    if (!exe) return resolve({ ok: false, detail: "找不到 codex.exe" });
    execFile(exe, ["queue", "--thread", threadId, "--message", text], { env: { ...process.env, CODEX_HOME }, windowsHide: true, timeout: 60000 }, (err, out, errOut) => {
      resolve({ ok: !err, detail: String(out || errOut || (err && err.message) || "").replace(/\s+/g, " ").slice(0, 300) });
    });
  });
}

// 每個 thread 一把鎖：同一個 thread 一次只處理一則，避免兩個 app-server 互搶或重複送訊。
const threadLocks = new Map();
function withThreadLock(threadId, fn) {
  const prev = threadLocks.get(threadId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  threadLocks.set(threadId, tail);
  tail.then(() => { if (threadLocks.get(threadId) === tail) threadLocks.delete(threadId); });
  return run;
}

// 送一則訊息到 Codex thread。
// 回傳（waitMs 內）：{ ok, via, status, detail, turnId, approvals }
//   status：replied（回合結束）／sending（已送出、回合還在跑；背景繼續等，結果用 onUpdate 通知）／queued（改用 codex queue，等 App 處理）／failed／unknown
//   approvals：回合中被拒絕的核准或輸入請求（平台不代替使用者核准）
// 規則（2026-11-20 Codex「整理對話職責」審查）：
// - 不設定 approvalPolicy／sandboxPolicy：turn/start 的這兩個參數會沿用到之後的回合，會改到使用者在 App 的設定。
// - 等待逾時不砍掉 app-server（會中斷回合）；背景繼續等到 maxMs，回合結束才關閉、釋放寫入權。
// - 走了 queue 的訊息不會再改走 app-server 重送（呼叫端不要自動重試）。
// Codex App 的佇列裡還有沒有這則（用平台開頭 [local-hub #N] 比對；唯讀開 queue_1.sqlite）。
// 回傳 true／false；讀不到資料庫回傳 null（不確定）。2026-11-24：使用者在電腦上從 Codex 佇列刪掉訊息，平台要能看出來。
export function codexQueueHas(threadId, marker, codexHome = codexHomeDir()) {
  try {
    const db = new DatabaseSync(path.join(codexHome, "queue_1.sqlite"), { readOnly: true });
    try { return Boolean(db.prepare("SELECT 1 FROM queued_items WHERE thread_id = ? AND instr(payload_json, ?) > 0 LIMIT 1").get(threadId, marker)); }
    finally { db.close(); }
  } catch { return null; }
}

// 平台自己（app-server）正在跑的 Codex 回合；重啟前檢查用（只記憶體內，hub 結束就消失）
const codexActive = new Map();
export const codexActiveTurns = () => [...codexActive.entries()].map(([threadId, v]) => ({ threadId, ...v }));
export function codexSend(threadId, text, { waitMs = 180000, maxMs = 30 * 60000, model = null, effort = null, onUpdate = () => {} } = {}) {
  return new Promise((resolveFirst) => {
    withThreadLock(threadId, async () => {
      let done = null, turnId = null;
      const approvals = [];
      const s = openAppServer({
        onNotification: (m) => {
          if (m.method === "turn/completed") done ||= { ok: true, status: "replied", detail: "回合已完成" };
          if (m.method === "error") done ||= { ok: false, status: "failed", detail: `回合錯誤：${JSON.stringify(m.params || {}).slice(0, 200)}` };
        },
        onServerRequest: (m, reply) => approvals.push({ method: m.method, at: new Date().toISOString(), reply: reply.result?.decision || "error" }),
      });
      const finish = (r) => ({ via: "app-server", turnId, approvals, ...r });
      try {
        // Omitting model preserves the thread's current setting. Passing null is an
        // override too on some app-server versions and can reset it to the default.
        const resumeArgs = { threadId };
        if (model) resumeArgs.model = model;
        // 紀錄上百 MB 的對話載入要超過 30 秒（2026-12-18 使用者 #3586：99 MB 的對話送訊失敗）
        const rs = await s.call("thread/resume", resumeArgs, 180000);
        if (rs.error) {
          // App 正在開這個 thread 時，有時回 active writer，有時 thread/resume 直接卡到逾時（2026-12-22 #4382：使用者 11:13 在 Codex App 打字後，平台送的都卡住）
          if (/active writer|逾時：thread\/resume/i.test(rs.error.message || "")) {
            await s.close();
            const q = await queueSend(threadId, text);
            return resolveFirst({ ok: q.ok, via: "queue", status: q.ok ? "queued" : "failed", detail: `App 正在使用這個 thread，改用 codex queue（要 App 處理；不會改走 app-server 重送）：${q.detail}` });
          }
          return resolveFirst(finish({ ok: false, status: "failed", detail: `thread/resume 失敗：${rs.error.message}` }));
        }
        const ts = await s.call("turn/start", { threadId, input: [{ type: "text", text }], ...(effort ? { effort } : {}) }, 60000);
        if (ts.error) return resolveFirst(finish({ ok: false, status: "failed", detail: `turn/start 失敗：${ts.error.message}` }));
        turnId = ts.result?.turn?.id || null;
        const t0 = Date.now(); codexActive.set(threadId, { turnId, startedAt: new Date().toISOString() });
        let reported = false;
        while (!done && Date.now() - t0 < maxMs) {
          await new Promise((r) => setTimeout(r, 1000));
          if (!reported && !done && Date.now() - t0 >= waitMs) { reported = true; resolveFirst(finish({ ok: true, status: "sending", detail: `已送出，${Math.round(waitMs / 1000)} 秒內回合未結束，背景繼續等待` })); }
        }
        const final = finish(done || { ok: false, status: "unknown", detail: `等待 ${Math.round(maxMs / 60000)} 分鐘回合仍未結束；請用 rollout 確認` });
        if (reported) onUpdate(final); else resolveFirst(final);
      } catch (e) {
        resolveFirst(finish({ ok: false, status: "failed", detail: e.message }));
      } finally { codexActive.delete(threadId); await s.close(); }
    });
  });
}
