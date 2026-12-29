// 手機 App 用的訊息索引（2026-11-22，契約見 PROJECT-STATUS.md「待 App 對接」）。
// 把 Claude jsonl／Codex rollout 逐步讀進 data\app.sqlite，給每個對話一個單調遞增的 seq。
// - 只讀紀錄檔，不修改；依檔案位移逐步讀（只處理完整的行），不必每次整份解析。
// - 只收使用者訊息、助理文字、必要的系統狀態；工具內容不收，只記數量。
// - item 寫入後不再改內容（只有 final 旗標會補上），App 可以安心用 seq 增量同步。
import path from "node:path";
import fs from "node:fs";
import { transcriptPath, forgetTranscriptPath } from "../lifecycle/transcript.mjs";
import { rolloutPath } from "../codex/adapter.mjs";
import { transcriptFile as agyTranscript, userRequestText, agyChain } from "../agy/adapter.mjs";
import { cleanUser } from "../history.mjs";

const CHUNK = 4 * 1024 * 1024;
const HEAD_RE = /^\[(local-hub|agent-relay) #(\d+)\]【([^】]*)】\s*/;

function wakeUser(body) {
  const w = body.match(/^【平台例行：叫醒】[\s\S]*?讀完後處理使用者的訊息(?:（local-hub #(\d+)）)?：「([\s\S]*?)」(?=\s*(?:$|【(?:平台保管的脈絡摘要|舊對話最近的原文|接手說明)))/);
  return w ? { role: "user", source: w[1] ? "手機" : null, relayId: w[1] ? Number(w[1]) : null, text: w[2].trim() } : null;
}

// 平台加的開頭 → { role, source, relayId, text }
// Claude Code 會把長的貼上內容包成 <pasted_content id="…">…</pasted_content id="…">：先拆掉，平台開頭才認得出來
// （2026-12-23 #4622：沒拆時 relayId 是空的，App 對不上待送訊息，一直卡在畫面底下）
// 長訊息常只有前約 900 字在外殼裡、後半接在外面（切在字中間），也可能前面有字或有好幾段（#4650）：成對的標籤都拿掉、前後直接接回。
export const unwrapPasted = (text) => {
  let s = String(text);
  const ids = new Set([...s.matchAll(/<pasted_content id="([^"]*)">/g)].map((m) => m[1]).filter((id) => s.includes(`</pasted_content id="${id}">`)));
  for (const id of ids) s = s.split(`<pasted_content id="${id}">`).map((p, k) => (k ? p.replace(/^\r?\n/, "") : p)).join("")
    .split(`</pasted_content id="${id}">`).map((p, k, all) => { if (k) p = p.replace(/^(\r?\n){1,2}/, ""); return k < all.length - 1 ? p.replace(/\r?\n$/, "") : p; }).join("");
  return ids.size ? s.trim() : text;
};
// Claude Code 把子任務的回報、別的 Claude 對話直接傳來的話，也以使用者身分寫進紀錄：整則就是一個外殼時標成代理訊息，不算使用者說的（2026-12-23 #4692）
export function fromModel(text) {
  const m = String(text).trim().match(/^<(agent-message|cross-session-message|teammate-message)\b([^>]*)>\r?\n?([\s\S]*?)\r?\n?<\/\1>$/);
  if (!m) return null;
  let body = m[3];
  const frame = body.match(/^\[Subagent hand-back\][^\n]*\n([\s\S]*)$/);
  if (frame) body = frame[1].replace(/^ {2}/gm, ""); // 拿掉固定的說明那行與每行兩格縮排
  const name = (m[2].match(/\b(?:from-name|teammate_id)="([^"]*)"/) || [])[1];
  return { role: "agent", source: name || (m[1] === "agent-message" ? "子任務" : "其他對話"), relayId: null, text: body.trim() || "（沒有內容）" };
}
export function parseHead(text) {
  text = unwrapPasted(text);
  const model = fromModel(text); if (model) return model;
  const m = text.match(HEAD_RE);
  if (!m) {
    // 換新對話（startFresh）的開工訊息直接當 claude --bg 的參數送出，沒有平台開頭（#3872）
    const w = wakeUser(text.replace(/ ⏎ /g, "\n").trim());
    if (w) return w;
    // 沒有夾帶使用者訊息的開工訊息是平台自己寫的，Claude Code 卻記成真人輸入（2026-12-23 #4762）
    if (/^\s*【平台例行：/.test(text)) return { role: "platform", source: "local-hub", relayId: null, text: text.replace(/ ⏎ /g, "\n").trim() };
    return { role: "user", source: null, relayId: null, text };
  }
  const inner = m[3];
  const body = text.slice(m[0].length).replace(/ ⏎ /g, "\n").trim();
  const relayId = m[1] === "local-hub" ? Number(m[2]) : null;
  if (/^使用者本人經手機/.test(inner)) return { role: "user", source: "手機", relayId, text: body };
  if (/平台例行/.test(inner)) {
    // 叫醒時使用者的訊息併在開工訊息裡送出（換新對話時後面還接著摘要、最近原文、接手說明，#3861）：時間軸把它顯示成使用者那則（排在 AI 回覆前面、App 的待送訊息能對上）
    const w = wakeUser(body);
    if (w) return w;
    return { role: "platform", source: "local-hub", relayId, text: body };
  }
  const src = (inner.match(/來源：(?:local-hub／)?([^｜】]+)/) || [])[1] || "程式";
  return { role: "agent", source: src.trim(), relayId, text: body };
}

// 終端機裡沒送出的文字會和下一則黏在一起送出（2026-12-08 #1732）：一則紀錄裡有多個平台開頭就拆開。
// 平台拒收內文含開頭格式的訊息，所以第二個開頭一定是黏上來的另一則。
const NEXT_HEAD = /(?=\[local-hub #\d+\]【)/;
export function splitMerged(it) {
  if (!it.relayId || it.role === "assistant" || !it.text) return [it];
  const [first, ...rest] = it.text.split(NEXT_HEAD);
  if (!rest.length) return [it];
  const seen = new Set([it.relayId]), out = [{ ...it, text: first.trim() }];
  for (const seg of rest) {
    const h = parseHead(seg);
    if (!h.relayId || seen.has(h.relayId)) continue;
    seen.add(h.relayId);
    out.push({ ...it, id: `${it.id}#${h.relayId}`, role: h.role, source: h.source, relayId: h.relayId, text: h.text });
  }
  return out;
}

// 只有確定是使用者發的才標成使用者，其他一律不是（2026-12-23 #4696）：
// ①平台自己送的、開頭寫明「使用者本人經手機」；②直接在 Claude 裡打字的，Claude Code 會記 origin.kind = "human"。
// 子任務、別的對話、背景通知，以及將來新增的未知來源，都不會被當成使用者。
export function claudeHead(text, origin) {
  const h = parseHead(text);
  if (origin === "peer") return h.role === "user" ? { ...h, role: "agent", source: "其他對話" } : h;
  if (h.role !== "user" || h.relayId != null || h.source === "手機" || origin === "human") return h;
  return { ...h, role: "platform", source: "系統" };
}

// Claude jsonl 的一行 → item 或 null；tools 回報工具呼叫次數
function claudeEntry(e) {
  // 對方工作中途送進來的訊息（手機 App、平台送訊、Remote Control）記成 attachment／queued_command，不是一般的 user（2026-11-22 發現）
  if (e.type === "attachment" && e.attachment?.type === "queued_command" && !e.isSidechain && e.uuid) {
    // prompt 可能是字串，或內容陣列（文字＋圖片）
    const p = e.attachment.prompt;
    const t = typeof p === "string" ? p : Array.isArray(p) ? [p.filter((x) => x.type === "text").map((x) => x.text).join("\n"), p.some((x) => x.type === "image") ? "（圖片）" : ""].filter(Boolean).join("\n") : "";
    const u = cleanUser(t);
    if (!u.text) return null;
    const h = claudeHead(u.text, e.attachment.origin?.kind ?? e.origin?.kind);
    return { id: `c:${e.uuid}`, role: h.role, kind: "text", at: e.attachment.timestamp || e.timestamp, text: h.text, source: h.source, relayId: h.relayId };
  }
  if (e.isSidechain || (e.type !== "user" && e.type !== "assistant") || !e.uuid) return null;
  const c = e.message?.content;
  if (e.isCompactSummary) return { id: `c:${e.uuid}`, role: "platform", kind: "compact", at: e.timestamp, text: "（Claude Code 自動壓縮了上下文）" };
  if (e.type === "user") {
    if (e.isMeta) return null;
    const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
    if (!t) return null;
    const u = cleanUser(t);
    if (!u.text) return null;
    if (u.kind === "command") return { id: `c:${e.uuid}`, role: "platform", kind: "status", at: e.timestamp, text: u.text, source: "指令" };
    const h = claudeHead(u.text, e.origin?.kind);
    return { id: `c:${e.uuid}`, role: h.role, kind: "text", at: e.timestamp, text: h.text, source: h.source, relayId: h.relayId };
  }
  const tools = Array.isArray(c) ? c.filter((x) => x.type === "tool_use").length : 0;
  let text = Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n").trim() : typeof c === "string" ? c.trim() : "";
  // 用 SendUserFile 傳給使用者的檔案（2026-11-23 使用者 #113：對話說傳了圖，App 卻看不到）
  const sent = Array.isArray(c) ? c.filter((x) => x.type === "tool_use" && x.name === "SendUserFile" && x.input) : [];
  const sentFiles = sent.flatMap((x) => [].concat(x.input.files || []).map(String));
  if (sent.length) text = [text, ...sent.flatMap((x) => [x.input.caption ? String(x.input.caption) : null, ...[].concat(x.input.files || []).map((f) => `傳送檔案：${f}`)])].filter(Boolean).join("\n");
  if (!text) return { tools };
  return { id: `c:${e.uuid}`, role: "assistant", kind: "text", at: e.timestamp, text, tools, final: e.message?.stop_reason === "end_turn" && !tools, ...(sentFiles.length ? { sentFiles } : {}) };
}

// Antigravity transcript.jsonl 的一行 → item 或 null（USER_INPUT／PLANNER_RESPONSE；其他步驟算工具）
function agyEntry(o) {
  const id = `g:${o.created_at}:${o.step_index}:${o.type}`;
  if (o.type === "USER_INPUT") {
    const t = userRequestText(o.content); if (!t) return null;
    const h = parseHead(t);
    return { id, role: h.role, kind: "text", at: o.created_at, text: h.text, source: h.source, relayId: h.relayId };
  }
  if (o.type === "PLANNER_RESPONSE") {
    const t = String(o.content || "").trim();
    const tools = Array.isArray(o.tool_calls) ? o.tool_calls.length : 0;
    return t ? { id, role: "assistant", kind: "text", at: o.created_at, text: t, tools, final: !tools } : (tools ? { tools } : null);
  }
  if (o.source === "MODEL" || /TOOL|COMMAND|FILE|SEARCH|BROWSER/.test(String(o.type))) return { tools: 1 };
  return null;
}

// Codex rollout 的一行 → item、turn lifecycle event 或 null
function codexEntry(o) {
  const p = o.payload || {};
  if (o.type === "event_msg" && p.type === "task_started") return { taskStarted: true, at: o.timestamp, key: p.turn_id };
  if (o.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) return { taskComplete: true, aborted: p.type === "turn_aborted", at: o.timestamp, key: p.turn_id, error: p.error?.message ? String(p.error.message) : null };
  if (o.type !== "response_item") return null;
  if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") return { tools: 1 };
  if (p.type !== "message" || !p.id) return null;
  const raw = (p.content || []).map((x) => x.text || "").join("").trim();
  if (p.role === "user") {
    const t = raw.replace(/^(\s*<([a-z_]+)>[\s\S]*?<\/\2>)+/, "").trim(); // 去掉開頭的 <environment_context> 等系統區塊
    if (!t) return null;
    const h = parseHead(t);
    return { id: `x:${p.id}`, role: h.role, kind: "text", at: o.timestamp, text: h.text, source: h.source, relayId: h.relayId };
  }
  if (p.role === "assistant" && raw) return { id: `x:${p.id}`, role: "assistant", kind: "text", at: o.timestamp, text: raw };
  return null;
}

// 錯誤訊息縮短成一句（額度用完的 Codex 訊息很長、還帶網址）
function shortError(m) {
  // Antigravity：RESOURCE_EXHAUSTED … Individual quota reached … Resets in 4h34m33s（使用者 #275）
  if (/quota reached|RESOURCE_EXHAUSTED/i.test(m)) { const t = m.match(/Resets in\s*(?:(\d+)h)?\s*(?:(\d+)m)?/i); return `額度用完${t ? `（約 ${t[1] ? `${t[1]} 小時 ` : ""}${t[2] || 0} 分後恢復）` : ""}`; }
  if (/usage limit/i.test(m)) { const t = m.match(/try again at ([^.]+(?:\.\s*\d+\s*(?:AM|PM))?)/i); return `額度用完${t ? `（${t[1].trim()} 後可再試）` : ""}`; }
  return m.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function createTimeline({ db, convSessions }) {
  // convSessions(convId) → [{ key, file, provider }]，舊的在前（Claude：各段 session；Codex：rollout）
  db.exec(`
CREATE TABLE IF NOT EXISTS tl_sources (conv_id TEXT NOT NULL, key TEXT NOT NULL, file TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
  pending_tools INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, key));
CREATE TABLE IF NOT EXISTS tl_items (conv_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
  at TEXT, text TEXT NOT NULL, source TEXT, tool_count INTEGER NOT NULL DEFAULT 0, relay_id INTEGER, session TEXT, final INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conv_id, seq), UNIQUE (conv_id, id));
CREATE INDEX IF NOT EXISTS tl_relay ON tl_items (relay_id);
-- 沒有這個，「這則代轉訊息在對話的第幾則」會走主鍵把整個對話的內文讀一遍（firstFinalAfterRelay 停頓 1.7–2.4 秒，使用者 #3322）
CREATE INDEX IF NOT EXISTS tl_conv_relay ON tl_items (conv_id, relay_id, seq) WHERE relay_id IS NOT NULL;
-- 對話清單每次都問「最後一則使用者訊息／最後一則結束回覆」；沒有這兩個索引要讀整個對話的內文，冷讀時卡住事件迴圈數秒（使用者 #3309）
CREATE INDEX IF NOT EXISTS tl_last_user ON tl_items (conv_id, at) WHERE role = 'user' AND kind = 'text' AND at IS NOT NULL AND substr(ltrim(text), 1, 1) <> '<';
CREATE INDEX IF NOT EXISTS tl_last_final ON tl_items (conv_id, seq) WHERE role = 'assistant' AND kind = 'text' AND final = 1;
CREATE TABLE IF NOT EXISTS tl_turns (conv_id TEXT NOT NULL, session TEXT NOT NULL, turn_id TEXT NOT NULL,
  state TEXT NOT NULL, at TEXT, error TEXT, PRIMARY KEY (conv_id, session, turn_id));
CREATE INDEX IF NOT EXISTS tl_turn_latest ON tl_turns (conv_id, at DESC);
CREATE TABLE IF NOT EXISTS tl_meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS tl_sent (conv_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (conv_id, path));`);
  // 索引格式版本：解析規則改了就整個重建（下次打開對話時重讀紀錄）。2：收進工作中途送進來的訊息（queued_command）；3：其中帶圖片的內容陣列
  const TL_VERSION = "6";
  if (db.prepare("SELECT v FROM tl_meta WHERE k = 'version'").get()?.v !== TL_VERSION) {
    db.exec("DELETE FROM tl_items; DELETE FROM tl_sources; DELETE FROM tl_turns;");
    db.prepare("INSERT OR REPLACE INTO tl_meta (k, v) VALUES ('version', ?)").run(TL_VERSION);
  }
  if (!db.prepare("PRAGMA table_info(tl_items)").all().some((c) => c.name === "data")) db.exec("ALTER TABLE tl_items ADD COLUMN data TEXT");
  const q = {
    src: db.prepare("SELECT * FROM tl_sources WHERE conv_id = ? AND key = ?"),
    addSrc: db.prepare("INSERT INTO tl_sources (conv_id, key, file) VALUES (?, ?, ?)"),
    setSrc: db.prepare("UPDATE tl_sources SET file = ?, offset = ?, pending_tools = ? WHERE conv_id = ? AND key = ?"),
    maxSeq: db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM tl_items WHERE conv_id = ?"),
    add: db.prepare("INSERT OR IGNORE INTO tl_items (conv_id, seq, id, role, kind, at, text, source, tool_count, relay_id, session, final) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"),
    lastAssistant: db.prepare("SELECT seq FROM tl_items WHERE conv_id = ? AND session = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1"),
    setFinal: db.prepare("UPDATE tl_items SET final = 1 WHERE conv_id = ? AND seq = ?"),
    putTurn: db.prepare("INSERT INTO tl_turns (conv_id, session, turn_id, state, at, error) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(conv_id, session, turn_id) DO UPDATE SET state = excluded.state, at = excluded.at, error = excluded.error"),
    lastTurn: db.prepare("SELECT turn_id, state, at, error FROM tl_turns WHERE conv_id = ? ORDER BY at DESC LIMIT 1"),
    after: db.prepare("SELECT * FROM tl_items WHERE conv_id = ? AND seq > ? ORDER BY seq LIMIT ?"),
    before: db.prepare("SELECT * FROM tl_items WHERE conv_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?"),
    byRelay: db.prepare("SELECT * FROM tl_items WHERE conv_id = ? AND relay_id = ? ORDER BY seq LIMIT 1"),
    replyAfter: db.prepare("SELECT * FROM tl_items WHERE conv_id = ? AND seq > ? AND role = 'assistant' AND final = 1 ORDER BY seq LIMIT 1"),
    errorAfter: db.prepare("SELECT * FROM tl_items WHERE conv_id = ? AND seq > ? AND id LIKE 'e:%' ORDER BY seq LIMIT 1"),
    hasSession: db.prepare("SELECT 1 FROM tl_items WHERE conv_id = ? LIMIT 1"),
    // 使用者本人最後傳訊（2026-11-25 #225／#226）：role=user 的文字（手機 App、電腦上直接打、Remote Control、Codex App 輸入）；
    // 排除開頭是 <…> 的內容（系統通知、背景工作、其他對話的 cross-session／agent 訊息）；Agent 轉交與平台訊息本來就是 role agent／platform
    relaySeq: db.prepare("SELECT seq FROM tl_items WHERE conv_id = ? AND relay_id = ? ORDER BY seq LIMIT 1"),
    finalAfterSeq: db.prepare("SELECT seq, at, text FROM tl_items WHERE conv_id = ? AND seq > ? AND role = 'assistant' AND kind = 'text' AND final = 1 ORDER BY seq LIMIT 1"),
    finalAfterAt: db.prepare("SELECT seq, at, text FROM tl_items WHERE conv_id = ? AND at > ? AND role = 'assistant' AND kind = 'text' AND final = 1 ORDER BY seq LIMIT 1"),
    lastFinal: db.prepare("SELECT seq, at, text FROM tl_items WHERE conv_id = ? AND role = 'assistant' AND kind = 'text' AND final = 1 ORDER BY seq DESC LIMIT 1"),
    lastUser: db.prepare("SELECT MAX(at) AS at FROM tl_items WHERE conv_id = ? AND role = 'user' AND kind = 'text' AND at IS NOT NULL AND substr(ltrim(text), 1, 1) <> '<'"),
  };
  const locks = new Map();

  // 對話傳過的檔案：解析當下就記下來，打開圖片不必再掃整份紀錄（掃描超過閘道時限會讓預覽失敗，使用者 #5910）
  const sentKey = (p) => path.resolve(String(p)).toLowerCase();
  const markSent = (convId, p) => { db.prepare("INSERT OR IGNORE INTO tl_sent (conv_id, path) VALUES (?,?)").run(convId, sentKey(p)); };
  const wasSent = (convId, p) => Boolean(db.prepare("SELECT 1 FROM tl_sent WHERE conv_id = ? AND path = ?").get(convId, sentKey(p)));

  function insert(convId, it, session, pendingTools) {
    for (const f of it.sentFiles || []) markSent(convId, f);
    const seq = q.maxSeq.get(convId).s + 1;
    const r = q.add.run(convId, seq, it.id, it.role, it.kind, it.at || null, String(it.text).slice(0, 200000), it.source || null,
      (it.tools || 0) + pendingTools, it.relayId ?? null, session, it.final ? 1 : 0);
    return r.changes > 0;
  }

  // 一次性修補（2026-12-08）：舊索引裡黏在一起的訊息拆開。不整個重建（媒體與失敗狀態無法從紀錄重讀），
  // 拆出來的接在最後面，App 增量同步才拿得到，卡在最下面的待送訊息才會消掉。
  if (!db.prepare("SELECT 1 FROM tl_meta WHERE k = 'pasted-repair-2'").get()) { // 舊資料補救：不升 TL_VERSION（升版會清空，Claude 舊訊息只剩這份）
    for (const r of db.prepare("SELECT * FROM tl_items WHERE role <> 'assistant' AND text LIKE '%<pasted_content id=%'").all()) {
      const h = parseHead(r.text);
      if (h.text === r.text) continue;
      const known = r.relay_id != null || h.relayId == null || q.relaySeq.get(r.conv_id, h.relayId); // 來源早就認出來（或本來就沒有）：只清文字
      if (known) db.prepare("UPDATE tl_items SET text = ? WHERE conv_id = ? AND seq = ?").run(h.text, r.conv_id, r.seq);
      else db.prepare("UPDATE tl_items SET role = ?, source = ?, relay_id = ?, text = ? WHERE conv_id = ? AND seq = ?").run(h.role, h.source, h.relayId, h.text, r.conv_id, r.seq);
    }
    db.prepare("INSERT INTO tl_meta (k, v) VALUES ('pasted-repair-2', '1')").run();
  }
  if (!db.prepare("SELECT 1 FROM tl_meta WHERE k = 'model-msg-repair'").get()) { // 舊資料補救：子任務與其他對話的話曾標成使用者（#4692）
    for (const r of db.prepare("SELECT conv_id, seq, text FROM tl_items WHERE role = 'user' AND relay_id IS NULL AND (text LIKE '<agent-message%' OR text LIKE '<cross-session-message%' OR text LIKE '<teammate-message%')").all()) {
      const h = fromModel(r.text);
      if (h) db.prepare("UPDATE tl_items SET role = ?, source = ?, text = ? WHERE conv_id = ? AND seq = ?").run(h.role, h.source, h.text, r.conv_id, r.seq);
    }
    db.prepare("INSERT INTO tl_meta (k, v) VALUES ('model-msg-repair', '1')").run();
  }
  if (!db.prepare("SELECT 1 FROM tl_meta WHERE k = 'wake-msg-repair'").get()) { // 舊資料補救：平台的開工訊息曾標成使用者（#4762）
    for (const r of db.prepare("SELECT conv_id, seq, text FROM tl_items WHERE role = 'user' AND relay_id IS NULL AND text LIKE '【平台例行：%'").all()) {
      const h = parseHead(r.text);
      if (h.role === "platform") db.prepare("UPDATE tl_items SET role = ?, source = ? WHERE conv_id = ? AND seq = ?").run(h.role, h.source, r.conv_id, r.seq);
    }
    db.prepare("INSERT INTO tl_meta (k, v) VALUES ('wake-msg-repair', '1')").run();
  }
  if (!db.prepare("SELECT 1 FROM tl_meta WHERE k = 'split-repair'").get()) {
    for (const r of db.prepare("SELECT * FROM tl_items WHERE relay_id IS NOT NULL AND role <> 'assistant' AND text LIKE '%[local-hub #%]【%'").all()) {
      const [first, ...more] = splitMerged({ id: r.id, role: r.role, kind: r.kind, at: r.at, text: r.text, source: r.source, relayId: r.relay_id });
      if (first.text === r.text) continue;
      db.prepare("UPDATE tl_items SET text = ? WHERE conv_id = ? AND seq = ?").run(first.text, r.conv_id, r.seq);
      for (const part of more) if (!q.relaySeq.get(r.conv_id, part.relayId)) insert(r.conv_id, part, r.session, 0);
    }
    db.prepare("INSERT INTO tl_meta (k, v) VALUES ('split-repair', '1')").run();
  }

  async function readSource(convId, s) {
    let row = q.src.get(convId, s.key);
    if (!row) {
      if (q.hasSession.get(convId)) insert(convId, { id: `b:${s.key}`, role: "platform", kind: "session-break", at: null, text: s.provider === "claude" ? "已建立新上下文，舊紀錄保留可查" : "紀錄來源改變" }, s.key, 0);
      q.addSrc.run(convId, s.key, s.file); row = q.src.get(convId, s.key);
    }
    let size; try { size = fs.statSync(s.file).size; } catch { return; }
    let offset = row.offset, pending = row.pending_tools;
    if (size < offset) offset = 0; // 檔案被截短（不該發生）就重讀；UNIQUE(id) 會擋掉重複
    const fh = await fs.promises.open(s.file, "r");
    try {
      while (offset < size) {
        const len = Math.min(CHUNK, size - offset), buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, offset);
        const end = buf.lastIndexOf(0x0a);
        if (end < 0) { if (len === CHUNK) { offset += len; continue; } break; } // 沒有完整的一行：等下次（超長行直接跳過）
        const lines = buf.subarray(0, end).toString("utf8").split("\n");
        db.exec("BEGIN");
        try {
          for (const line of lines) {
            if (!line.trim()) continue;
            let e; try { e = JSON.parse(line); } catch { continue; }
            const it = s.provider === "claude" ? claudeEntry(e) : s.provider === "antigravity" ? agyEntry(e) : codexEntry(e);
            if (!it) continue;
            if (it.taskStarted) {
              if (it.key) q.putTurn.run(convId, s.key, it.key, "working", it.at || null, null);
              continue;
            }
            if (it.taskComplete) {
              if (it.key) q.putTurn.run(convId, s.key, it.key, it.aborted ? "interrupted" : it.error ? "failed" : "completed", it.at || null, it.error || null);
              const last = q.lastAssistant.get(convId, s.key);
              // 2026-11-25 #232：回合帶錯誤結束（Codex 額度用完等）→ 插一則「回合沒有完成」狀態，前面的訊息顯示失敗
              if (it.error) { insert(convId, { id: `e:${it.key || it.at}`, role: "platform", kind: "status", at: it.at, text: `（回合沒有完成：${shortError(it.error)}）` }, s.key, 0); continue; }
              if (last && !it.aborted) q.setFinal.run(convId, last.seq);
              if (it.aborted) insert(convId, { id: `a:${it.key || it.at}`, role: "platform", kind: "status", at: it.at, text: "（回合被中斷）" }, s.key, 0);
              continue;
            }
            if (!it.id) { pending += it.tools || 0; continue; }
            if (it.role === "assistant") { if (insert(convId, it, s.key, pending)) pending = 0; }
            else for (const part of splitMerged(it)) insert(convId, part, s.key, 0);
          }
          offset += end + 1;
          q.setSrc.run(s.file, offset, pending, convId, s.key);
          db.exec("COMMIT");
        } catch (err) { db.exec("ROLLBACK"); throw err; }
      }
    } finally { await fh.close(); }
  }

  // 把某個對話讀到最新（同一個對話同時只跑一次）
  function refresh(convId) {
    const prev = locks.get(convId) || Promise.resolve();
    const job = prev.then(async () => { for (const s of convSessions(convId)) if (s.file) await readSource(convId, s); });
    locks.set(convId, job.catch(() => {}));
    return job;
  }

  // Claude Code 以使用者身分寫進紀錄的系統通知（背景工作 <task-notification> 等）：顯示成一行系統事件，不算「我」說的話
  // （在讀取時轉換，舊的索引不用重建；2026-11-23 使用者 #100）
  const SYS_RE = /^\s*<(task-notification|system-reminder|local-command-stdout|local-command-caveat|command-name|bash-input|bash-stdout)>/;
  function asEvent(r) {
    if ((r.role !== "user" && r.role !== "platform") || r.kind !== "text" || !SYS_RE.test(r.text)) return r;
    const tag = (n) => (r.text.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`)) || [])[1]?.trim();
    const sum = tag("summary") || tag("command-name") || r.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const kindName = /task-notification/.test(r.text) ? "背景工作" : "系統";
    return { ...r, role: "platform", kind: "event", source: kindName, text: `${kindName}：${sum}`.slice(0, 160) };
  }
  const view0 = (r) => ({ seq: r.seq, id: r.id, role: r.role, kind: r.kind, at: r.at, text: r.text, source: r.source, toolCount: r.tool_count, relayMessageId: r.relay_id, final: Boolean(r.final), mediaId: r.kind === "media" ? r.id.replace(/^media:/, "") : null });
  // 快問（使用者 #5818、#5819）：聊天裡的泡泡，作答＝在這個對話送出 reply＋答案；不排隊、沒答就捲走。
  // 「交辦對象額度用完」的提示（qn:）也是一題單選。
  const askOf = (r) => {
    const n = /^qn:(\d+)$/.exec(r.id)?.[1];
    if (n) return { ask: { type: "single", question: `⚠️ ${r.text.replace(/^（|）$/g, "")}`, options: ["請你接手"], default: "等它額度恢復", reply: `回覆 #${n} 的中斷提示（先確認它做到哪裡，不要重做已完成的部分）：` } };
    if (!r.id.startsWith("ask:") || !r.data) return {};
    try { return { ask: JSON.parse(r.data) }; } catch { return {}; }
  };
  const view = (r) => asEvent({ ...view0(r), ...askOf(r) });
  function page(convId, { after = null, before = null, limit = 50 } = {}) {
    limit = Math.max(1, Math.min(200, Number(limit) || 50));
    if (before != null) {
      const rows = q.before.all(convId, before, limit + 1);
      const more = rows.length > limit;
      return { items: rows.slice(0, limit).reverse().map(view), hasMore: more };
    }
    if (after == null) { // 沒給 cursor：最新的 limit 則
      const rows = q.before.all(convId, Number.MAX_SAFE_INTEGER, limit + 1);
      return { items: rows.slice(0, limit).reverse().map(view), hasMore: rows.length > limit };
    }
    const rows = q.after.all(convId, after, limit + 1);
    return { items: rows.slice(0, limit).map(view), hasMore: rows.length > limit };
  }
  const lastSeq = (convId) => q.maxSeq.get(convId).s;
  const lastUserAt = (convId) => q.lastUser.get(convId)?.at || null;
  // 平台訊息 #id 在對話裡的位置與回覆
  function delivery(convId, relayId) {
    const d = q.byRelay.get(convId, relayId);
    if (!d) return null;
    const r = q.replyAfter.get(convId, d.seq);
    const e = q.errorAfter.get(convId, d.seq);
    // 送達後先遇到「回合沒有完成」才遇到回覆（或沒有回覆）→ 失敗
    if (e && (!r || e.seq < r.seq)) return { deliveredAt: d.at, deliveredSeq: d.seq, repliedAt: null, replySeq: null, failed: true, error: e.text.replace(/^（回合沒有完成：|）$/g, "") };
    return { deliveredAt: d.at, deliveredSeq: d.seq, repliedAt: r?.at || null, replySeq: r?.seq || null };
  }
  // 全部文字（找對話提到的檔案用）
  const textsQ = db.prepare("SELECT seq, at, role, text FROM tl_items WHERE conv_id = ? AND kind = 'text' ORDER BY seq");
  const texts = (convId) => textsQ.all(convId);
  // 平台自己知道、但對話紀錄裡沒有的狀態（例如 Antigravity 因額度用完根本沒收進訊息）→ 插一則狀態
  function addStatus(convId, id, prefix, detail, at = new Date().toISOString()) { return insert(convId, { id, role: "platform", kind: "status", at, text: `（${prefix}${shortError(String(detail || "失敗"))}）` }, "platform", 0); }
  // 快問：text 是舊版 App 看得到的純文字版，data 給新版畫泡泡
  function addAsk(convId, id, ask, at = new Date().toISOString()) {
    const text = [`（快問）${ask.question}`, ask.options.length ? `選項：${ask.options.join("／")}` : "", `沒回的話：${ask.default}`].filter(Boolean).join("\n");
    const ok = insert(convId, { id, role: "platform", kind: "status", at, text }, "platform", 0);
    if (ok) db.prepare("UPDATE tl_items SET data = ? WHERE conv_id = ? AND id = ?").run(JSON.stringify(ask), convId, id);
    return ok;
  }
  // 明確發布的圖片產物：以獨立時間軸項目交給 App／Web 呈現，不從一般文字或絕對路徑猜測。
  function addFile(convId, artifactId, text, at = new Date().toISOString()) { return insert(convId, { id: `file:${artifactId}`, role: "platform", kind: "message", at, text, source: "傳送檔案" }, "platform", 0); }
  function addMedia(convId, artifactId, title, at = new Date().toISOString()) { return insert(convId, { id: `media:${artifactId}`, role: "platform", kind: "media", at, text: title || "圖片產物", source: "媒體產物" }, "platform", 0); }
  // 某則送訊（relay id）進對話後的第一則「回合最終回覆」；對不到 relay id 時退回用送達時間
  const firstFinalAfterRelay = (convId, relayId, deliveredAt) => {
    const hit = q.relaySeq.get(convId, relayId);
    return (hit ? q.finalAfterSeq.get(convId, hit.seq) : q.finalAfterAt.get(convId, deliveredAt || "")) || null;
  };
  const lastFinal = (convId) => q.lastFinal.get(convId) || null;
  const codexTurnState = (convId) => q.lastTurn.get(convId) || null;
  return { version: TL_VERSION, firstFinalAfterRelay, lastFinal, codexTurnState, refresh, page, lastSeq, lastUserAt, delivery, texts, addAsk, addStatus, addMedia, addFile, wasSent, markSent };
}

// 對話 → 紀錄檔清單（舊的在前）
export function sessionFiles(conv) {
  if (!conv) return [];
  const ids = [...new Set([conv.jobSessionId, ...(conv.sessionHistory || []).slice().reverse(), conv.sessionId].filter(Boolean))];
  // 舊 session 的紀錄檔可能被刪掉：跳過那一份，不讓整個訊息頁失敗
  return ids.map((id) => { const f = transcriptPath(id); if (!f) return null; try { return { key: id, file: f, provider: "claude", mtime: fs.statSync(f).mtimeMs }; } catch { forgetTranscriptPath(id); return null; } })
    .filter(Boolean).sort((a, b) => a.mtime - b.mtime);
}
export function rolloutFiles(threadId) {
  const f = rolloutPath(threadId);
  return f ? [{ key: threadId, file: f, provider: "codex" }] : [];
}

export function agyFiles(id) {
  // 接續對話：舊紀錄在前、新紀錄在後
  return agyChain(id).map((cid) => { const f = agyTranscript(cid); return f ? { key: cid, file: f, provider: "antigravity" } : null; }).filter(Boolean);
}
