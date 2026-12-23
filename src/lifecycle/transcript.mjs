// 唯讀解析 Claude 對話紀錄（jsonl）：最後活動時間、上下文大小、回合是否結束、某時間之後的回覆。
import fs from "node:fs";
import path from "node:path";
import { claudeHomeDir } from "../platform.mjs";

const claudeConfigDir = claudeHomeDir();

// 找到的路徑記起來：對話清單每次輪詢都會問，逐一掃所有專案資料夾會霸占事件迴圈（CPU 取樣）
const found = new Map();
export function forgetTranscriptPath(sessionId) { found.delete(sessionId); }
export function transcriptPath(sessionId) {
  // 命中就直接用，不再每次 existsSync；紀錄檔被刪掉時呼叫端用 forgetTranscriptPath 清掉（2026-12-22 舊 session 檔被刪，訊息頁 500）
  const hit = found.get(sessionId);
  if (hit) return hit;
  const root = path.join(claudeConfigDir, "projects");
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) { found.set(sessionId, f); return f; }
    }
  } catch {}
  return null;
}

// 讀最後 maxBytes 的內容，解析成物件（第一行可能被切斷，丟掉）
export function tailEntries(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(file), len = Math.min(st.size, maxBytes), buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r"); fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
    const lines = buf.toString("utf8").split("\n");
    if (len < st.size) lines.shift();
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

const isMain = (e) => !e.isSidechain && !e.isCompactSummary && (e.type === "user" || e.type === "assistant");
const textOf = (e) => {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  return "";
};
const hasToolUse = (e) => Array.isArray(e.message?.content) && e.message.content.some((x) => x.type === "tool_use");

// 主對話的精簡內容，檔案沒變就用上次解析的結果。以前每次輪詢都把每個對話重讀 2 MB、整份 JSON 解析，
// 一次霸占事件迴圈好幾秒，手機就收到 503（2026-12-17 使用者 #3449）。只留文字與用量，不留工具輸出，省記憶體。
const parsed = new Map();
function mainOf(file) {
  const st = fs.statSync(file), hit = parsed.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) { parsed.delete(file); parsed.set(file, hit); return hit; }
  const main = tailEntries(file).filter(isMain).map((e) => ({ type: e.type, timestamp: e.timestamp, text: textOf(e), toolUse: hasToolUse(e), usage: e.type === "assistant" ? e.message?.usage || null : null }));
  const v = { size: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString(), main };
  parsed.delete(file); parsed.set(file, v);
  if (parsed.size > 48) parsed.delete(parsed.keys().next().value);
  return v;
}

// 摘要資訊：最後活動時間（主對話的 user／assistant）、上下文 tokens 估計（最後一次 usage）、最後一回合是否已結束
export function summarize(sessionId) {
  const file = transcriptPath(sessionId);
  if (!file) return { file: null };
  let t;
  try { t = mainOf(file); } catch { return { file: null }; }
  const main = t.main;
  const last = main.at(-1);
  const u = main.findLast((e) => e.usage)?.usage || {};
  const contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
  // 回合結束：最後一筆主對話是助理的文字回覆、沒有呼叫工具
  const turnEnded = Boolean(last && last.type === "assistant" && !last.toolUse && last.text.trim());
  return { file, lastActivityAt: last?.timestamp || null, contextTokens, turnEnded, mtime: t.mtime };
}

// sinceIso 之後，助理的文字回覆（排除子代理）。回合結束的才標記 final。
export function repliesSince(sessionId, sinceIso) {
  const file = transcriptPath(sessionId);
  if (!file) return [];
  const since = Date.parse(sinceIso || 0);
  let all;
  try { all = mainOf(file).main; } catch { return []; }
  const main = all.filter((e) => Date.parse(e.timestamp) > since);
  const out = [];
  main.forEach((e, i) => {
    if (e.type !== "assistant") return;
    const t = e.text.trim();
    if (!t) return;
    const next = main[i + 1];
    out.push({ at: e.timestamp, text: t, final: !e.toolUse && (!next || next.type === "user") });
  });
  return out;
}

// 紀錄裡有沒有出現某段文字（確認訊息送達）
export function transcriptHas(sessionId, marker) {
  const file = transcriptPath(sessionId);
  if (!file) return false;
  return tailEntries(file, 512 * 1024).some((e) => isMain(e) && e.type === "user" && textOf(e).includes(marker));
}
