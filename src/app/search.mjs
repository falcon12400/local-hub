// 跨對話搜尋近期紀錄（2026-12-17 使用者 #3560～#3563）：查 App 訊息索引 tl_items，給 AI 回答「是哪個對話做的」。
const esc = (s) => s.replace(/[\\%_]/g, "\\$&");

export function searchConversations(db, { q, days = 7, now = Date.now(), perConv = 3, maxConvs = 15 }) {
  const terms = String(q || "").trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) return { error: "需要關鍵字" };
  days = Math.max(1, Math.min(365, Number(days) || 7));
  const since = new Date(now - days * 86400000).toISOString();
  const rows = db.prepare(`SELECT conv_id, seq, at, role, text FROM tl_items
    WHERE at >= ? AND kind = 'text' ${terms.map(() => "AND text LIKE ? ESCAPE '\\'").join(" ")}
    ORDER BY at DESC LIMIT 400`).all(since, ...terms.map((t) => `%${esc(t)}%`));
  const by = new Map();
  for (const r of rows) {
    let c = by.get(r.conv_id);
    if (!c) { if (by.size >= maxConvs) continue; by.set(r.conv_id, (c = { conversation: r.conv_id, matches: 0, hits: [] })); }
    c.matches++;
    if (c.hits.length < perConv) {
      const i = Math.max(0, r.text.toLowerCase().indexOf(terms[0].toLowerCase()));
      c.hits.push({ seq: r.seq, at: r.at, role: r.role, snippet: r.text.slice(Math.max(0, i - 60), i + 200).replace(/\s+/g, " ").trim() });
    }
  }
  return { terms, days, items: [...by.values()] };
}
