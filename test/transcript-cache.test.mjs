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

test("紀錄檔被刪掉時 sessionFiles 跳過那一份、不丟例外（2026-12-22 訊息頁伺服器錯誤）", async () => {
  const { sessionFiles } = await import("../src/app/timeline.mjs");
  const { transcriptPath } = await import("../src/lifecycle/transcript.mjs");
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "zz-test-deleted"); // 第一個測試已把設定目錄指到暫存資料夾
  fs.mkdirSync(dir, { recursive: true });
  const a = "00000000-dead-4000-8000-00000000000a", b = "00000000-dead-4000-8000-00000000000b";
  for (const id of [a, b]) fs.writeFileSync(path.join(dir, `${id}.jsonl`), "{}\n");
  try {
    assert.ok(transcriptPath(a)); // 進快取
    fs.unlinkSync(path.join(dir, `${a}.jsonl`));
    const got = sessionFiles({ sessionId: b, sessionHistory: [a] });
    assert.deepEqual(got.map((x) => x.key), [b]);
    assert.equal(transcriptPath(a), null, "快取已清掉");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
