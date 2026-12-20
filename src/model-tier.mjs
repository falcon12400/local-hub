// 模型「貴／中／便宜」標示（2026-11-27 使用者 #501）：由平台統一判斷，App 與網頁只顯示。
// 依模型名稱粗略分級（額度消耗相對高低），不是實際價格；認不出來的回 null，只顯示模型名稱。
export function modelTier(id) {
  const m = String(id || "").toLowerCase();
  if (!m) return null;
  if (/opus/.test(m)) return "貴";
  if (/(^|[-_. ])(haiku|flash|mini|nano|lite)($|[-_. ])/.test(m)) return "便宜";
  if (/sonnet/.test(m)) return "中";
  if (/gemini.*pro|ultra/.test(m)) return "貴";
  if (/^gpt-|^o\d/.test(m)) return "中";
  return null;
}
export function claudeModelFromFlags(flags) {
  if (!Array.isArray(flags)) return null;
  const i = flags.indexOf("--model");
  return i >= 0 && flags[i + 1] ? String(flags[i + 1]) : null;
}
