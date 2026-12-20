// 換新對話時要帶的「最近原文」（2026-12-18 使用者 #3753）：從平台時間軸取最後幾則使用者／助理文字，
// 由程式組一段連續的原文（不挑「相關」、不用模型），排除純確認（OK、收到）與平台例行訊息，從尾端往前補到字數預算。
// 只讀資料庫，不寫入。
const ACK = /^(ok|okay|好|好的|收到|了解|知道了|謝謝|感謝|嗯|👍)[。.!！\s]*$/i;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…（後略，完整內容在時間軸 seq）` : s);

export function recentTurns(db, convId, { maxChars = 6000, perItem = 800, maxItems = 16 } = {}) {
  let rows;
  try {
    rows = db.prepare("SELECT seq, at, role, text FROM tl_items WHERE conv_id = ? AND kind = 'text' ORDER BY seq DESC LIMIT 80").all(convId);
  } catch { return { text: "", count: 0, fromSeq: null, toSeq: null }; }
  const picked = [];
  let used = 0;
  for (const r of rows) {
    const t = String(r.text || "").trim();
    if (!t || ACK.test(t)) continue;
    if (t.startsWith("【平台") || t.startsWith("<")) continue; // 平台例行訊息與系統標記
    const body = clip(t.replace(/\r/g, ""), perItem);
    if (used + body.length > maxChars && picked.length) break;
    picked.push({ seq: r.seq, at: r.at, role: r.role, body });
    used += body.length;
    if (picked.length >= maxItems) break;
  }
  picked.reverse();
  const tw = (iso) => { try { return new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(5, 16).replace("T", " "); } catch { return "?"; } };
  const text = picked.map((p) => `[seq ${p.seq}・${tw(p.at)}・${p.role === "user" ? "使用者" : "你"}] ${p.body}`).join("\n");
  return { text, count: picked.length, fromSeq: picked[0]?.seq ?? null, toSeq: picked.at(-1)?.seq ?? null };
}
