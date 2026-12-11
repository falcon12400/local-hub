import { fileURLToPath } from "node:url";
const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
// 回覆控制碼註冊表（2026-11-28，使用者／Codex #784）
// 對話在每則回覆最後另起一行寫的「控制碼」都登記在這裡：名稱、比對規則、允許值、是否必填、漏寫處置、產生給對話看的規則文字。
// 要新增一種控制碼：在 REPLY_CODES 加一筆即可，記憶檔規則（CLAUDE.md）、漏寫提醒、通知判斷都會跟著走。
//
// 欄位：
//   id        程式用名稱
//   label     給人看的名稱（提醒訊息用）
//   re        比對一行的正規表示式（g、m；第 1 個群組可選的前綴，值在最後一個群組）
//   values    允許值（null＝不限，自由文字）
//   required  每則「工作回覆」是否必填（漏寫＝missing；寫了不認得的值＝invalid）
//   providers 這條規則適用的對話種類（目前只有 Claude 對話收得到共用記憶規則）
//   onMissing { remind: 漏寫時提醒補寫；suppressDone: 漏寫時不得視為完成、不發完成通知 }
//   fix       提醒訊息裡「請補上」的格式說明
//   rule      產生到共用記憶（CLAUDE.md）給對話看的規則
// 三個狀態怎麼選（使用者：只給選項不給依據會亂選）。CLAUDE.md、漏寫提醒、開工訊息共用這一份。
const STATUS_GUIDE = [
  "由上往下判斷，符合第一個就用它：",
  "1. `🏁 執行：需要使用者處理`：沒有使用者的決定、授權、資料或動作，這件事就做不下去。回覆裡要寫清楚請他做什麼。",
  "2. `🏁 執行：進行中`：現在真的還有東西在跑或在等（背景工作、程式、另一個對話的回覆），之後你會接著回報。只是「打算接下來做」不算。",
  "3. `🏁 執行：已完成`：其他情況。交代的事做完了或問題回答完了；順口問要不要做額外的事也算已完成。做不成、你也不會再試時，說明原因後也用這個。",
];
// 沒開記憶功能時沒有 CLAUDE.md 可讀：寫進開工訊息（指令參數不能換行）
export const STATUS_LINE = ` ⏎ 【回覆規則】每則回覆的最後另起一行標示狀態，平台用它顯示燈號和通知使用者。${STATUS_GUIDE.join(" ⏎ ").replaceAll("`", "")} ⏎ `;

// 要問使用者：技能是否被想起來全靠 AI 自己，所以開工訊息、CLAUDE.md、漏登記提醒都帶這一句（使用者）
export const ASK_LINE = `需要使用者選擇、批准或回答才能繼續時，用 ask-user-decision 技能登記問題（node ${CLI} decision add …，問題會顯示在這個對話頁面上方，使用者在手機點選項就能回），不要只把問題寫在回覆文字裡。`;
export const askReminderText = (at = "") => `【問使用者】你剛才的回覆${at ? `（${at}）` : ""}標了「🏁 執行：需要使用者處理」，但平台沒有收到登記的問題。${ASK_LINE}如果只是要使用者去做某個動作（登入、按確認等），不用登記，請忽略這則。`;

export const REPLY_CODES = [
  {
    id: "memory",
    label: "記憶旗標",
    re: /^[ \t>*-]*📝\s*(共用)?記憶[:：]\s*(.+?)\s*$/gmu,
    values: null,
    required: true,
    providers: ["claude"],
    onMissing: { remind: true, suppressDone: false },
    fix: "「📝 記憶：<值得長期記住的事>」、「📝 共用記憶：<所有對話都適用的使用者偏好>」或「📝 記憶：無」",
    rule: `## 長期記憶的標記（平台會處理）
**每一則回覆**的最後都要另起一行寫記憶旗標（平台會檢查，漏了會請你補）：
- \`📝 記憶：<一句話>\`：這次出現只屬於這個專案、值得長期記住的事（合作夥伴與分工、使用者的決定或偏好、限制、重要約定）
- \`📝 共用記憶：<一句話>\`：所有對話都適用的使用者偏好
- \`📝 記憶：無\`：這次沒有值得記的
有多件事可以寫多行。平台看到標記會整理進記憶檔（也會更新或取代舊的），你不用自己改記憶檔。不要寫機密。`,
  },
  {
    id: "status",
    label: "執行狀態",
    re: /^[ \t>*-]*🏁\s*執行[:：]\s*(.+?)\s*$/gmu,
    values: ["進行中", "已完成", "需要使用者處理"],
    required: true,
    providers: ["claude", "codex", "agy"], // 三個系列共通的通知契約（使用者）；記憶旗標只給 Claude
    explainInReminder: true, // Codex／Antigravity 不讀共用記憶 CLAUDE.md，漏寫提醒要附上完整規則
    onMissing: { remind: true, suppressDone: true },
    fix: "「🏁 執行：進行中」、「🏁 執行：已完成」或「🏁 執行：需要使用者處理」",
    rule: `## 執行狀態控制碼（使用者）
**每則回覆**的最後另起一行標示目前狀態（平台會檢查，漏了會請你補，且沒寫就不會通知使用者）。
${STATUS_GUIDE.join("\n")}
「已完成」和「需要使用者處理」會通知使用者，「進行中」不會。
要主動通知使用者時（POST /api/app/notifications）必須帶 \`status\`，只接受「已完成」或「需要使用者處理」，「進行中」會被拒絕。`,
  },
];

export const codeById = (id) => REPLY_CODES.find((c) => c.id === id) || null;
const appliesTo = (c, convId) => !convId || c.providers.some((p) => String(convId).startsWith(`${p}:`));

// 解析一則回覆：每種控制碼 → { present, values: [...], value（最後一個）, valid }
export function parseCodes(text) {
  const out = {};
  for (const c of REPLY_CODES) {
    const vals = [...String(text || "").matchAll(new RegExp(c.re.source, c.re.flags))].map((m) => m[m.length - 1].trim());
    const last = vals.length ? vals[vals.length - 1] : null;
    out[c.id] = { present: vals.length > 0, values: vals, value: last, valid: last == null ? false : !c.values || c.values.includes(last) };
  }
  return out;
}

// 這則回覆缺哪些必填控制碼：[{ id, reason: "missing"|"invalid" }]（只算適用該對話的）
export function checkReply(text, convId = null) {
  const parsed = parseCodes(text); const problems = [];
  for (const c of REPLY_CODES) {
    if (!c.required || !appliesTo(c, convId)) continue;
    const p = parsed[c.id];
    if (!p.present) problems.push({ id: c.id, reason: "missing" });
    else if (!p.valid) problems.push({ id: c.id, reason: "invalid", value: p.value });
  }
  return problems;
}

// 漏寫處置的彙總：要不要提醒、是否不得視為完成
export function missingPolicy(problems) {
  const codes = problems.map((p) => codeById(p.id));
  return { remind: codes.some((c) => c.onMissing.remind), suppressDone: codes.some((c) => c.onMissing.suppressDone) };
}

// 給對話看的規則（產生到共用記憶 CLAUDE.md）
export const renderRules = () => [...REPLY_CODES.map((c) => c.rule), `## 要問使用者的時候\n${ASK_LINE}`].join("\n\n");

// 漏寫提醒訊息
export function reminderText(problems, at = "") {
  const lines = problems.map((p) => { const c = codeById(p.id); return `- ${c.label}${p.reason === "invalid" ? `（「${p.value}」不是允許的值）` : ""}：${c.fix}`; });
  const explain = problems.map((p) => codeById(p.id)).filter((c) => c.explainInReminder).map((c) => c.rule);
  return `【回覆控制碼】你剛才那則回覆${at ? `（${at}）` : ""}最後缺少或寫錯控制碼。請補上那則的：\n${lines.join("\n")}\n只要回一行補上即可，不必重做工作。之後**每一則回覆**最後都要照格式加上控制碼（平台會自動處理）。${explain.length ? `\n\n規則說明：\n${explain.join("\n\n")}` : ""}`;
}

// 對外（診斷用）：不含正規表示式
export const describeCodes = () => REPLY_CODES.map(({ id, label, values, required, providers, onMissing, fix }) => ({ id, label, values, required, providers, onMissing, fix }));

// 執行狀態（使用者）：從「最後一則回合結束回覆」的 🏁 控制碼判讀；沒寫或寫錯＝unknown（普通回覆不當完成）
export function executionFromReply(last, { inProgressVerified = true } = {}) {
  if (!last) return { state: "unknown", evidence: "no-final-reply", at: null };
  const p = parseCodes(last.text).status;
  if (!p.present) return { state: "unknown", evidence: "reply-missing-code", at: last.at, seq: last.seq };
  if (!p.valid) return { state: "unknown", evidence: "reply-invalid-code", value: p.value, at: last.at, seq: last.seq };
  if (!inProgressVerified && codeById("status").values[0] === p.value) return { state: "unknown", evidence: "reply-in-progress-unverified", value: p.value, at: last.at, seq: last.seq };
  return { state: { 進行中: "working", 已完成: "completed", 需要使用者處理: "needs-user" }[p.value], evidence: "reply-code", value: p.value, at: last.at, seq: last.seq };
}

// 規則文字的取得方式：Claude 讀共用記憶 CLAUDE.md（renderRules）；Codex／Antigravity 靠第一次漏寫時的提醒訊息（reminderText 附完整規則）。
// 只給某個對話看的規則（目前用不到，備用）：
export const rulesFor = (convId) => REPLY_CODES.filter((c) => appliesTo(c, convId)).map((c) => c.rule).join("\n\n");

// A reply's in-progress marker is evidence only when the platform can observe work.
export const unverifiedProgressReminder = (at = "") => `【執行狀態核對】${at ? `你在 ${at} ` : ""}標示了「🏁 執行：進行中」，但平台找不到仍在執行或等待的受控工作。請勿只因為「接下來會做」就標示進行中：先用 \`node ${CLI} job run <你的對話 ID> --cwd <工作資料夾> -- <程式與參數>\` 登記長工作（需要等待時再用 \`job waiting\`）；若尚未開始，請改回覆目前進度並在真正開始後再標示。若工作已結束，請以「🏁 執行：已完成」或「🏁 執行：需要使用者處理」收尾。`;
