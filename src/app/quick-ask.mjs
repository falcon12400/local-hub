// 快問的內容檢查（使用者 #5818～#5820）。回傳 { error } 或 { ask }。
export function quickAsk({ type, question, options = [], default: fallback } = {}) {
  const clean = (x, n) => String(x ?? "").trim().slice(0, n);
  const q = clean(question, 500), d = clean(fallback, 300), opts = (Array.isArray(options) ? options : []).map((o) => clean(o, 100)).filter(Boolean);
  if (!["single", "multi", "text"].includes(type)) return { error: "type 要是 single、multi 或 text" };
  if (!q) return { error: "需要 question" };
  if (!d) return { error: "需要 default：使用者沒回時你打算怎麼做" };
  if (type !== "text" && (opts.length < 2 || opts.length > 8)) return { error: "單選／多選要 2～8 個選項" };
  return { ask: { type, question: q, options: type === "text" ? [] : opts, default: d, reply: `回覆快問「${q.slice(0, 40)}」：` } };
}
