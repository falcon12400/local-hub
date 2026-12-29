// 讀視窗檢測（tier 2）的畫面分類（2026-12-09 使用者 #2108）：把 claude attach 畫面的文字歸成幾種狀態。
// 只做字串比對，不用 AI。actionable＝這種畫面代表對方需要有人處理或沒送出（會通知發問者）。
const LABELS = {
  permission: "卡在授權／確認視窗，需要有人按確認",
  "rate-limit": "額度或用量上限提示",
  menu: "停在選單／選擇畫面",
  "draft-in-input": "輸入框裡有沒送出的文字",
  working: "仍在工作中（顯示可中斷的執行畫面）",
  "idle-prompt": "停在空的輸入框（回合已結束）",
  "unknown-screen": "無法辨識的畫面",
};
export const screenLabel = (kind) => LABELS[kind] || kind;

// 平台代按確認的安全條件：是授權視窗，而且游標停在「1. Yes」（不是 No、也不是「不再詢問」之類的後面選項）。（2026-12-14 使用者 #3014）
export function canConfirmScreen(lines = []) {
  if (classifyScreen({ lines }).kind !== "permission") return false;
  const cur = lines.filter((l) => /^\s*[❯›>]\s*\d\./.test(l));
  return cur.length === 1 && /^\s*[❯›>]\s*1\.\s*Yes\b(?!.*(don't ask again|and don.t ask|always))/i.test(cur[0]);
}
// 授權視窗的選項清單：[{ n, text, selected }]；不是授權視窗回 []（使用者 #3017：選項完整複製到手機，由平台代選）
export function dialogOptions(lines = []) {
  if (classifyScreen({ lines }).kind !== "permission") return [];
  const out = [];
  for (const l of lines.slice(-14)) { const m = l.match(/^\s*([❯›>])?\s*(\d)\.\s+(\S.*?)\s*$/); if (m) out.push({ n: Number(m[2]), text: m[3], selected: !!m[1] }); }
  const ok = out.length >= 2 && out.every((o, i) => o.n === i + 1);
  return ok ? out : [];
}
export function classifyScreen({ lines = [], box = null } = {}) {
  const text = lines.join("\n");
  let kind;
  if (/Do you want to (proceed|make this edit|create|run|allow)|Yes, and don't ask again|❯\s*1\.\s*Yes|Esc to cancel|requires approval|Allow this/i.test(text)) kind = "permission";
  else if (/(usage|rate) limit (reached|hit)|You've hit your (usage )?limit|limit (will )?resets?/i.test(text)) kind = "rate-limit";
  // 選單一定有游標停在某個編號上；只有編號清單的是一般回覆內容（使用者 #5913、#5914 誤報）
  else if (/^\s*[❯›]\s*\d\.\s+\S/m.test(text) && !/esc to interrupt/i.test(text)) kind = "menu";
  else if (/esc to interrupt/i.test(text)) kind = "working";
  else if (typeof box === "string" && box.trim()) kind = "draft-in-input";
  else if (box === "") kind = "idle-prompt";
  else kind = "unknown-screen";
  const actionable = ["permission", "rate-limit", "menu", "draft-in-input"].includes(kind);
  const tail = lines.filter((l) => l.trim()).slice(-8).join(" ⏎ ").replace(/\s+/g, " ").slice(0, 400);
  return { kind, actionable, label: screenLabel(kind), excerpt: kind === "draft-in-input" ? `輸入框：${String(box).slice(0, 120)}` : tail };
}
