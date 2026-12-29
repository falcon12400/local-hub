import test from "node:test";
import assert from "node:assert/strict";
import { parseUsage } from "../src/agy/quota.mjs";
import { agyExhausted } from "../src/app/quota-notice.mjs";

const SCREEN = [
  "└ Models & Quota",
  "  Account: someone@example.com",
  "GEMINI MODELS",
  "  Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen",
  "  Weekly Limit Remaining",
  "    [███████████░░░] 93.43%",
  "    Refreshes in 140h 35m",
  "  Five Hour Limit Remaining",
  "    [██████████░░░░] 88.21%",
  "    Refreshes in 43m",
  "CLAUDE AND GPT MODELS",
  "  Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
  "  Weekly Limit Remaining",
  "    [█████████████░] 92.72%",
  "    Refreshes in 157h 43m",
  "  Five Hour Limit Remaining",
  "    [██████████████] 100.00%",
  "    Quota available",
  "GEMINI 4 ARGON",
  "  For paid Pro plans, Argon quota is separate. Higher Argon quota is available on Ultra plans.",
  "  Gemini 4 Argon Weekly Limit",
  "    [██████████████] 100.00%",
  "    Quota available",
  "  │Within each group, models share a weekly limit and a 5-hour limit.",
].join("\n");

test("Antigravity /usage 畫面解析：每組的週／5 小時剩餘％與重置時間", () => {
  const now = Date.parse("2026-11-23T13:00:00Z");
  const r = parseUsage(SCREEN, now);
  assert.deepEqual(r.groups.map((g) => [g.name, g.weekly?.remainingPercent, g.fiveHour?.remainingPercent ?? null]), [["Gemini", 93.43, 88.21], ["Claude／GPT", 92.72, 100], ["Argon", 100, null]]);
  assert.equal(r.groups[0].fiveHour.resetsAt, "2026-11-23T13:43:00.000Z");
  assert.equal(r.groups[0].weekly.resetsAt, new Date(now + (140 * 60 + 35) * 60000).toISOString());
  assert.equal(r.groups[1].fiveHour.resetsAt, null);
});

test("重置時間含天數、或讀不懂時：換算天數／回 null，不退回現在時間", () => {
  const now = Date.parse("2026-11-27T00:00:00Z");
  const r = parseUsage(["GEMINI MODELS", "  Weekly Limit Remaining", "    [█] 0%", "    Refreshes in 6d 23h 10m", "  Five Hour Limit Remaining", "    [█] 0%", "    Quota exhausted"].join("\n"), now);
  assert.equal(r.groups[0].weekly.resetsAt, new Date(now + (6 * 1440 + 23 * 60 + 10) * 60000).toISOString());
  assert.equal(r.groups[0].fiveHour.resetsAt, null);
});

test("生圖用量：數 generate_image 呼叫，429 錯誤取 quotaResetTimeStamp", async () => {
  const { scanTranscript } = await import("../src/agy/images.mjs");
  const NL = String.fromCharCode(10);
  const err = "Encountered error in step execution: image failed to generate: 429 Too Many Requests, body: {\"status\": \"RESOURCE_EXHAUSTED\", \"metadata\": {\"quotaResetTimeStamp\": \"2026-11-23T14:02:22Z\", \"model\": \"gemini-3.1-flash-image\"}}";
  const text = [
    { created_at: "2026-11-23T13:00:00Z", type: "PLANNER_RESPONSE", tool_calls: [{ name: "generate_image" }, { name: "generate_image" }] },
    { created_at: "2026-11-23T13:09:07Z", type: "GENERIC", content: err },
  ].map((o) => JSON.stringify(o)).join(NL);
  const r = scanTranscript(text);
  assert.deepEqual(r.calls, ["2026-11-23T13:00:00Z", "2026-11-23T13:00:00Z"]);
  assert.deepEqual(r.errors, [{ at: "2026-11-23T13:09:07Z", resetsAt: "2026-11-23T14:02:22Z", model: "gemini-3.1-flash-image" }]);
});

test("生圖剩餘估計：每次用完記一筆（該 5 小時視窗成功張數），剩餘＝中位數－目前視窗已用", async () => {
  const fs = await import("node:fs"); const path = await import("node:path"); const { fileURLToPath } = await import("node:url");
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "test-agyimg-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prev = process.env.AGY_HOME; process.env.AGY_HOME = dir;
  test.after(() => { if (prev === undefined) delete process.env.AGY_HOME; else process.env.AGY_HOME = prev; });
  const logs = path.join(dir, "brain", "c1", ".system_generated", "logs"); fs.mkdirSync(logs, { recursive: true });
  const NL = String.fromCharCode(10);
  const call = (at, n = 1) => ({ created_at: at, type: "PLANNER_RESPONSE", tool_calls: Array.from({ length: n }, () => ({ name: "generate_image" })) });
  const fail = (at, reset) => ({ created_at: at, type: "GENERIC", content: `image failed to generate: 429 {"status": "RESOURCE_EXHAUSTED", "quotaResetTimeStamp": "${reset}", "model": "gemini-3.1-flash-image"}` });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), [
    call("2026-11-20T01:00:00Z", 10), fail("2026-11-20T02:00:00Z", "2026-11-20T05:00:00Z"),   // 10 次呼叫、1 次失敗 → 用完時成功 9 張
    call("2026-11-23T10:00:00Z", 3),                                                            // 目前視窗已用 3 張
  ].map((o) => JSON.stringify(o)).join(NL) + NL);
  const { agyImageUsage } = await import("../src/agy/images.mjs");
  const r = agyImageUsage({ now: Date.parse("2026-11-23T11:00:00Z"), windowEnd: "2026-11-23T14:00:00Z", historyFile: path.join(dir, "h.json") });
  assert.deepEqual([r.estimate.capacity, r.estimate.samples, r.estimate.usedInWindow, r.estimate.remaining], [9, 1, 3, 6]);
  assert.equal(r.exhausted, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "h.json"), "utf8")).samples[0].used, 9);
});

test("臨時推論對話的標題前綴可辨識", async () => {
  const { EPHEMERAL_TITLE } = await import("../src/agy/adapter.mjs");
  assert.ok(EPHEMERAL_TITLE.test("你是 local-hub 的一次性無狀態推論工作者。請……"));
  assert.ok(!EPHEMERAL_TITLE.test("幫我看一下範例網站"));
});

test("畫面重畫的殘字不蓋掉已讀到的百分比", () => {
  const r = parseUsage(["GEMINI MODELS", "  Five Hour Limit Remaining", "    [█] 0.00%", "    Refreshes in 43m", ".48%            39%", "CLAUDE AND GPT MODELS", "  Five Hour Limit Remaining", "    [█] 100.00%", "    Quota available", ".48%            39%"].join("\n"), 0);
  assert.deepEqual(r.groups.map((g) => g.fiveHour.remainingPercent), [0, 100]);
});

test("剩不到 1% 且在等恢復算用完；沒有恢復時間的小數殘字不算；重畫的第二份不收", () => {
  const block = (five, tail) => ["GEMINI MODELS", "  Weekly Limit Remaining", "    [█] 50%", "    Refreshes in 2d", "  Five Hour Limit Remaining", `    [█] ${five}%`, `    ${tail}`];
  const r = parseUsage([...block("0.22", "Refreshes in 34m"), ...block("100", "Quota available")].join("\n"), 0);
  assert.equal(r.groups.length, 1);
  assert.ok(agyExhausted(r, "gemini", 0));
  assert.equal(agyExhausted(parseUsage(block("0.56", "Quota available").join("\n"), 0), "gemini", 0), null);
});
