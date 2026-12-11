import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuotaNotice } from "../src/app/quota-notice.mjs";

const future = Math.floor(Date.now() / 1000) + 3600;
const mk = (over = {}) => createQuotaNotice({
  codexLimits: async () => ({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 0, resetsAt: future }, secondary: { usedPercent: 100, resetsAt: future } } }),
  claudeQuota: () => ({ fiveHour: { usedPercent: 37 }, weekly: { usedPercent: 58 } }),
  agyQuota: () => ({ groups: [{ id: "GEMINI MODELS", fiveHour: { remainingPercent: 0, resetsAt: new Date(future * 1000).toISOString() } }, { id: "CLAUDE AND GPT MODELS", fiveHour: { remainingPercent: 80 } }] }),
  ...over,
});

test("對方額度用完：送訊回應附提示與台灣時間；沒用完不附", async () => {
  const notice = mk();
  assert.match(await notice("codex:abc"), /Codex）額度已用完，預計 .+（台灣時間）恢復/);
  assert.equal(await notice("claude:某對話"), null);
  assert.match(await notice("agy:1"), /Antigravity/);
  assert.equal(await mk({ agyModelOf: () => "claude-sonnet" })("agy:1"), null); // 用的是另一組額度
});

test("查不到額度、逾時、重置時間已過：都不附提示，不影響送訊", async () => {
  assert.equal(await mk({ codexLimits: async () => { throw new Error("x"); } })("codex:a"), null);
  assert.equal(await mk({ codexLimits: () => new Promise(() => {}), timeoutMs: 10 })("codex:a"), null);
  assert.equal(await mk({ claudeQuota: () => ({ fiveHour: { usedPercent: 100, resetsAt: "2020-01-01T00:00:00Z" } }) })("claude:a"), null);
});
