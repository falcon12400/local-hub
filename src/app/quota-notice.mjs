// 送訊當下告知「對方額度用完」（2026-12-10 使用者 #2223）：寄件方在送出的回應裡就知道，不用事後等檢測發現沒回覆。
// 只附加提示，訊息照常排入；查額度失敗或逾時一律當作沒事，不影響送訊。
const when = (value) => {
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value || "");
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};
const notYetReset = (value, now) => { const ms = typeof value === "number" ? value * 1000 : Date.parse(value || ""); return !Number.isFinite(ms) || ms > now; };

// 各家：回 null＝沒用完；回 { resetsAt }＝用完（resetsAt 可能是 null）。多個視窗都滿時取最晚恢復的那個。
const latest = (windows) => (windows.length ? { resetsAt: windows.map((w) => w.resetsAt).sort((a, b) => (a > b ? 1 : -1)).at(-1) ?? null } : null);

export function codexExhausted(limits, now = Date.now()) {
  const r = limits?.rateLimits;
  if (!r || limits.ordinaryUsageAllowed !== false) return null;
  return latest([r.primary, r.secondary].filter((w) => w && w.usedPercent >= 100 && notYetReset(w.resetsAt, now))) || { resetsAt: null };
}
export function claudeExhausted(quota, now = Date.now()) {
  return latest([quota?.fiveHour, quota?.weekly].filter((w) => w && w.usedPercent >= 100 && notYetReset(w.resetsAt, now)));
}
// 讀數是否完整：有 Gemini 組、每個視窗都讀到百分比。不完整時不能拿來判斷「已恢復」。
export function agyQuotaReadable(quota) {
  const groups = quota?.groups || [];
  return groups.some((g) => /GEMINI/i.test(g.id)) && groups.every((g) => [g.fiveHour, g.weekly].every((w) => !w || w.remainingPercent != null));
}
export function agyExhausted(quota, model, now = Date.now()) {
  const family = /claude|gpt/i.test(model || "") ? /CLAUDE/i : /GEMINI/i;
  const g = (quota?.groups || []).find((x) => family.test(x.id));
  return g ? latest([g.fiveHour, g.weekly].filter((w) => w && (w.remainingPercent === 0 || (w.remainingPercent < 1 && w.resetsAt)) && notYetReset(w.resetsAt, now))) : null;
}

export function createQuotaNotice({ codexLimits, claudeQuota, agyQuota, agyModelOf = () => null, timeoutMs = 8000, now = () => Date.now() }) {
  // Codex 查額度逾時／失敗時（平台卡頓、大對話占住 app-server），沿用上一次「用完」的結果直到它預計恢復，
  // 否則會把額度用完誤判成「對方空閒沒回覆」（2026-12-18 改善提案 7382，同 7345／7347）。
  let lastCodexHit = null;
  return async function noticeFor(target) {
    try {
      let who, hit;
      if (target.startsWith("codex:")) {
        let timer;
        const limits = await Promise.race([codexLimits(), new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, null); })]).finally(() => clearTimeout(timer));
        who = "Codex";
        if (limits) { hit = codexExhausted(limits, now()); lastCodexHit = hit; }
        else if (lastCodexHit && (lastCodexHit.resetsAt == null || notYetReset(lastCodexHit.resetsAt, now()))) hit = lastCodexHit; // 查不到：沿用上次的用完狀態
      } else if (target.startsWith("agy:")) {
        who = "Antigravity"; hit = agyExhausted(agyQuota(), agyModelOf(target.slice(4)));
      } else { who = "Claude"; hit = claudeExhausted(claudeQuota()); }
      if (!hit) return null;
      const at = when(hit.resetsAt);
      return `⚠ 對方（${who}）額度已用完，${at ? `預計 ${at}（台灣時間）恢復` : "恢復時間未知"}。現在不會有回覆，請不要等；恢復後仍沒回覆再送一次。`;
    } catch { return null; }
  };
}

// 狀態列沒有帶 5 小時視窗（新視窗還沒開始）或視窗已過期時，額度其實是「沒用」，不該顯示成沒資料（使用者 #3758 額度中心「短：—」）。
export function normalizeClaudeQuota(q, now = Date.now()) {
  if (!q) return q;
  const fresh = (w) => w && w.usedPercent != null && !(w.resetsAt && Date.parse(w.resetsAt) <= now);
  const out = { ...q };
  if (!fresh(q.fiveHour)) out.fiveHour = { usedPercent: 0, resetsAt: null };
  if (q.weekly && q.weekly.resetsAt && Date.parse(q.weekly.resetsAt) <= now) out.weekly = { usedPercent: 0, resetsAt: null };
  return out;
}
