import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEphemeralTasks } from "../src/agy/ephemeral.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-ephemeral-"));
const images = path.join(dir, "images");
fs.mkdirSync(images);
const image = path.join(images, "reference.png");
fs.writeFileSync(image, "not-a-real-png-but-a-safe-test-file");
const modelList = [
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
  { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
];
let received;
const tasks = createEphemeralTasks({
  dataDir: path.join(dir, "data"), logsDir: path.join(dir, "logs"), roots: [images], models: async () => modelList,
  run: async (input) => { received = input; return { ok: true, text: "已完成測試推論" }; },
});

test("ephemeral uses cheap alias, accepts a same-equipment image group, and writes content-free audit", async () => {
  const result = await tasks.submit({ task: "faithful-prompt", prompt: "不要寫到稽核記錄", images: Array.from({ length: 5 }, () => image), model: "fast", context: { mode: "faithful" } }, { caller: "test-script" });
  assert.equal(result.code, 200);
  assert.equal(result.body.model, "gemini-3.8-flash-low");
  assert.equal(result.body.text, "已完成測試推論");
  assert.equal(received.model, "gemini-3.8-flash-low");
  assert.match(received.prompt, /reference\.png/);
  const audit = fs.readFileSync(path.join(dir, "logs", "ephemeral-tasks.jsonl"), "utf8");
  assert.ok(!audit.includes("不要寫到稽核記錄"));
  assert.ok(!audit.includes(image));
  assert.match(audit, /"imageCount":5/);
});

test("ephemeral resolves smart alias and rejects image paths outside registered roots", async () => {
  const smart = await tasks.submit({ prompt: "brief", model: "smart" });
  assert.equal(smart.body.model, "gemini-4-neon-medium");
  await assert.rejects(() => tasks.submit({ prompt: "brief", images: [path.join(dir, "elsewhere.png")] }), /找不到圖片檔案/);
});

test("asynchronous ephemeral work returns an id that can be polled", async () => {
  const delayed = createEphemeralTasks({
    dataDir: path.join(dir, "async-data"), logsDir: path.join(dir, "async-logs"), roots: [images], models: async () => modelList,
    run: async () => { await new Promise((resolve) => setTimeout(resolve, 10)); return { ok: true, text: "later" }; },
  });
  const submitted = await delayed.submit({ prompt: "brief", sync: false }, { sync: false });
  assert.equal(submitted.code, 202);
  assert.equal(submitted.body.status, "queued");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(delayed.get(submitted.body.taskId).status, "completed");
});

test("audit records content-free stage timing and classifies the outcome", async () => {
  const logs = path.join(dir, "timing-logs");
  const timed = createEphemeralTasks({
    dataDir: path.join(dir, "timing-data"), logsDir: logs, roots: [images], models: async () => modelList,
    run: async (input) => input.prompt.includes("SLOW")
      ? { ok: false, error: "print timeout after 1m0s with the turn still in progress; the response is partial", timing: { spawnMs: 12, firstOutputMs: null, cliMs: 60100, killedByPlatform: false, exitCode: 1 } }
      : { ok: true, text: "機密輸出內容", timing: { spawnMs: 8, firstOutputMs: 900, cliMs: 21000, killedByPlatform: false, exitCode: 0 } },
  });
  await timed.submit({ prompt: "fast one", images: [image] }, { caller: "timing-test" });
  await timed.submit({ prompt: "SLOW 機密提示詞", images: [image] }, { caller: "timing-test" });
  const raw = fs.readFileSync(path.join(logs, "ephemeral-tasks.jsonl"), "utf8");
  const [ok, slow] = raw.trim().split("\n").map(JSON.parse);
  assert.equal(ok.outcome, "ok");
  assert.equal(ok.timing.firstOutputMs, 900);
  assert.equal(ok.timing.cliMs, 21000);
  assert.equal(slow.outcome, "agy-print-timeout");
  assert.equal(slow.timing.firstOutputMs, null);
  assert.equal(slow.timing.killedByPlatform, false);
  assert.ok(Number.isInteger(slow.timing.totalMs));
  assert.ok(!raw.includes("機密"));
  assert.ok(!raw.includes(image));
});

test("transient invalid-model rejection from agy is retried once, then reported", async () => {
  let calls = 0;
  const flaky = createEphemeralTasks({
    dataDir: path.join(dir, "retry-data"), logsDir: path.join(dir, "retry-logs"), roots: [images], models: async () => modelList, retryDelayMs: 0,
    run: async () => (++calls === 1 ? { ok: false, error: "invalid model selection (--model x): not recognized" } : { ok: true, text: "ok" }),
  });
  const first = await flaky.submit({ prompt: "brief" });
  assert.equal(first.code, 200);
  assert.equal(calls, 2);
  let always = 0;
  const broken = createEphemeralTasks({
    dataDir: path.join(dir, "retry2-data"), logsDir: path.join(dir, "retry2-logs"), roots: [images], models: async () => modelList, retryDelayMs: 0,
    run: async () => { always++; return { ok: false, error: "invalid model selection (--model x)" }; },
  });
  const second = await broken.submit({ prompt: "brief" });
  assert.equal(second.code, 502);
  assert.equal(always, 2);
});

test("claude backend: explicit model, env alias, control-line stripping, and agy quota fallback", async () => {
  const calls = [];
  const mk = (extra) => createEphemeralTasks({
    dataDir: path.join(dir, `claude-data-${Math.random()}`), logsDir: path.join(dir, `claude-logs-${Math.random()}`), roots: [images], models: async () => modelList, retryDelayMs: 0,
    claude: async (i) => { calls.push(["claude", i.model]); return { ok: true, text: "claude 答案", backend: "claude" }; },
    ...extra,
  });
  // explicit
  const a = await mk({ run: async () => { throw new Error("agy must not run"); } }).submit({ prompt: "x", model: "claude-fast" });
  assert.equal(a.code, 200); assert.equal(a.body.model, "claude-fast");
  // env alias
  process.env.EPHEMERAL_BACKEND = "claude";
  try {
    const b = await mk({ run: async () => { throw new Error("agy must not run"); } }).submit({ prompt: "x", model: "smart" });
    assert.equal(b.body.model, "claude-smart");
  } finally { delete process.env.EPHEMERAL_BACKEND; }
  // quota fallback, audited
  const logs = path.join(dir, "fallback-logs");
  const c = await mk({ logsDir: logs, run: async () => ({ ok: false, error: "429 RESOURCE_EXHAUSTED: quota exceeded" }) }).submit({ prompt: "x", model: "fast" });
  assert.equal(c.code, 200); assert.equal(c.body.model, "claude-fast");
  const entry = JSON.parse(fs.readFileSync(path.join(logs, "ephemeral-tasks.jsonl"), "utf8").trim().split("\n").pop());
  assert.equal(entry.fallbackFrom, "gemini-3.8-flash-low"); assert.equal(entry.backend, "claude");
  // timeouts do not fall back
  const d = await mk({ run: async () => ({ ok: false, error: "print timeout after 1m0s quota" }) }).submit({ prompt: "x", model: "fast" });
  assert.equal(d.code, 502);
});
