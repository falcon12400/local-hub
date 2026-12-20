import assert from "node:assert/strict";
import test from "node:test";
import { normalizeClaudeQuota } from "../src/app/quota-notice.mjs";

test("5 小時視窗缺資料或已過期 → 當作沒用（0%），視窗有效就原樣", () => {
  const now = Date.parse("2026-12-18T16:00:00Z");
  assert.deepEqual(normalizeClaudeQuota({ fiveHour: null, weekly: { usedPercent: 70, resetsAt: "2026-12-20T00:00:00Z" } }, now).fiveHour, { usedPercent: 0, resetsAt: null });
  assert.deepEqual(normalizeClaudeQuota({ fiveHour: { usedPercent: 95, resetsAt: "2026-12-18T15:00:00Z" } }, now).fiveHour, { usedPercent: 0, resetsAt: null });
  assert.equal(normalizeClaudeQuota({ fiveHour: { usedPercent: 13, resetsAt: "2026-12-18T20:00:00Z" } }, now).fiveHour.usedPercent, 13);
  assert.equal(normalizeClaudeQuota({ fiveHour: { usedPercent: 13, resetsAt: "2026-12-18T20:00:00Z" }, weekly: { usedPercent: 71, resetsAt: "2026-12-20T00:00:00Z" } }, now).weekly.usedPercent, 71);
  assert.equal(normalizeClaudeQuota(null, now), null);
});

import { createQuotaNotice } from "../src/app/quota-notice.mjs";
test("Codex 額度查詢逾時：沿用上次的用完狀態直到預計恢復，不誤判成『沒用完』", async () => {
  let t = Date.parse("2026-12-18T15:00:00Z"); let mode = "exhausted";
  const full = { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt: "2026-12-18T20:00:00Z" }, secondary: null } };
  const n = createQuotaNotice({ codexLimits: async () => (mode === "exhausted" ? full : mode === "ok" ? { ordinaryUsageAllowed: true, rateLimits: {} } : null), claudeQuota: () => null, agyQuota: () => null, timeoutMs: 20, now: () => t });
  assert.match(await n("codex:x"), /額度已用完/);
  mode = "timeout"; assert.match(await n("codex:x"), /額度已用完/);   // 逾時 → 沿用
  t = Date.parse("2026-12-18T21:00:00Z"); assert.equal(await n("codex:x"), null); // 過了預計恢復時間 → 不再沿用
  mode = "ok"; t = Date.parse("2026-12-18T15:30:00Z"); assert.equal(await n("codex:x"), null); // 查得到而且沒用完 → 沒事
});
