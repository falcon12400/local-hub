// 唯讀解析 Claude 對話紀錄（jsonl）：最後活動時間、上下文大小、回合是否結束、某時間之後的回覆。
import fs from "node:fs";
import path from "node:path";
import { claudeHomeDir } from "../platform.mjs";

const claudeConfigDir = claudeHomeDir();

export function transcriptPath(sessionId) {
  const root = path.join(claudeConfigDir, "projects");
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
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

// 摘要資訊：最後活動時間（主對話的 user／assistant）、上下文 tokens 估計（最後一次 usage）、最後一回合是否已結束
export function summarize(sessionId) {
  const file = transcriptPath(sessionId);
  if (!file) return { file: null };
  const entries = tailEntries(file);
  const main = entries.filter(isMain);
  const last = main.at(-1);
  const lastAssistant = [...main].reverse().find((e) => e.type === "assistant" && e.message?.usage);
  const u = lastAssistant?.message?.usage || {};
  const contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
  // 回合結束：最後一筆主對話是助理的文字回覆、沒有呼叫工具
  const turnEnded = Boolean(last && last.type === "assistant" && !hasToolUse(last) && textOf(last).trim());
  return { file, lastActivityAt: last?.timestamp || null, contextTokens, turnEnded, mtime: fs.statSync(file).mtime.toISOString() };
}

// sinceIso 之後，助理的文字回覆（排除子代理）。回合結束的才標記 final。
export function repliesSince(sessionId, sinceIso) {
  const file = transcriptPath(sessionId);
  if (!file) return [];
  const since = Date.parse(sinceIso || 0);
  const main = tailEntries(file).filter(isMain).filter((e) => Date.parse(e.timestamp) > since);
  const out = [];
  main.forEach((e, i) => {
    if (e.type !== "assistant") return;
    const t = textOf(e).trim();
    if (!t) return;
    const next = main[i + 1];
    out.push({ at: e.timestamp, text: t, final: !hasToolUse(e) && (!next || next.type === "user") });
  });
  return out;
}

// 紀錄裡有沒有出現某段文字（確認訊息送達）
export function transcriptHas(sessionId, marker) {
  const file = transcriptPath(sessionId);
  if (!file) return false;
  return tailEntries(file, 512 * 1024).some((e) => isMain(e) && e.type === "user" && textOf(e).includes(marker));
}
