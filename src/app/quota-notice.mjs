// 送訊當下告知「對方額度用完」（2026-12-10 使用者）：寄件方在送出的回應裡就知道，不用事後等檢測發現沒回覆。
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
export function agyExhausted(quota, model, now = Date.now()) {
  const family = /claude|gpt/i.test(model || "") ? /CLAUDE/i : /GEMINI/i;
  const g = (quota?.groups || []).find((x) => family.test(x.id));
  return g ? latest([g.fiveHour, g.weekly].filter((w) => w && w.remainingPercent === 0 && notYetReset(w.resetsAt, now))) : null;
}

export function createQuotaNotice({ codexLimits, claudeQuota, agyQuota, agyModelOf = () => null, timeoutMs = 8000 }) {
  return async function noticeFor(target) {
    try {
      let who, hit;
      if (target.startsWith("codex:")) {
        let timer;
        const limits = await Promise.race([codexLimits(), new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, null); })]).finally(() => clearTimeout(timer));
        who = "Codex"; hit = codexExhausted(limits);
      } else if (target.startsWith("agy:")) {
        who = "Antigravity"; hit = agyExhausted(agyQuota(), agyModelOf(target.slice(4)));
      } else { who = "Claude"; hit = claudeExhausted(claudeQuota()); }
      if (!hit) return null;
      const at = when(hit.resetsAt);
      return `⚠ 對方（${who}）額度已用完，${at ? `預計 ${at}（台灣時間）恢復` : "恢復時間未知"}。現在不會有回覆，請不要等；恢復後仍沒回覆再送一次。`;
    } catch { return null; }
  };
}
