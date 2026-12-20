import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("對話紀錄：檔案沒變不重讀，有新內容就看得到", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-tr-"));
  fs.mkdirSync(path.join(home, "projects", "p"), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = home;
  const { summarize, repliesSince } = await import("../src/lifecycle/transcript.mjs");
  const f = path.join(home, "projects", "p", "s1.jsonl");
  const line = (type, text, at, extra = {}) => JSON.stringify({ type, timestamp: at, message: { content: [{ type: "text", text }], ...extra } }) + "\n";
  fs.writeFileSync(f, line("user", "問", "2026-01-01T00:00:00Z") + line("assistant", "答一", "2026-01-01T00:00:01Z", { usage: { input_tokens: 10, output_tokens: 5 } }));
  const a = summarize("s1");
  assert.equal(a.contextTokens, 15);
  assert.equal(a.turnEnded, true);
  const real = fs.readSync; let reads = 0;
  fs.readSync = (...x) => { reads++; return real(...x); };
  try {
    assert.deepEqual(summarize("s1"), a);
    assert.equal(repliesSince("s1", "2025-01-01T00:00:00Z")[0].text, "答一");
    assert.equal(reads, 0);
  } finally { fs.readSync = real; }
  fs.appendFileSync(f, line("user", "再問", "2026-01-01T00:00:02Z"));
  assert.equal(summarize("s1").turnEnded, false);
  assert.equal(summarize("s1").lastActivityAt, "2026-01-01T00:00:02Z");
  fs.rmSync(home, { recursive: true, force: true });
});
