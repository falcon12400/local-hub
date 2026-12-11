import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createTimeline } from "../src/app/timeline.mjs";

test("Claude Code 以使用者身分寫入的背景工作通知，顯示成一行系統事件（不是「我」）", async () => {
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "test-events-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "s.jsonl");
  const NL = String.fromCharCode(10);
  const note = ["<task-notification>", "<task-id>b3</task-id>", "<summary>Monitor event: \"Watch Antigravity\"</summary>", "<event>tick 3</event>", "</task-notification>"].join(NL);
  fs.writeFileSync(f, [
    { type: "user", uuid: "u1", timestamp: "2026-11-23T03:46:00Z", origin: { kind: "human" }, message: { content: "幫我畫圖" } },
    { type: "user", uuid: "u2", timestamp: "2026-11-23T03:46:30Z", origin: { kind: "task-notification" }, message: { content: note } },
    { type: "assistant", uuid: "a1", timestamp: "2026-11-23T03:47:00Z", message: { content: [{ type: "text", text: "畫好了" }], stop_reason: "end_turn" } },
  ].map((o) => JSON.stringify(o)).join(NL) + NL);
  const tl = createTimeline({ db: new DatabaseSync(":memory:"), convSessions: () => [{ key: "s", file: f, provider: "claude" }] });
  await tl.refresh("claude:x");
  const items = tl.page("claude:x", {}).items.filter((x) => x.kind !== "session-break");
  assert.deepEqual(items.map((x) => [x.role, x.kind, x.text]), [
    ["user", "text", "幫我畫圖"],
    ["platform", "event", "背景工作：Monitor event: \"Watch Antigravity\""],
    ["assistant", "text", "畫好了"],
  ]);
});

test("SendUserFile 傳給使用者的檔案變成一則訊息（說明＋「傳送檔案：路徑」）", async () => {
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  const dir = fs.mkdtempSync(path.join(base, "test-sent-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "s.jsonl");
  const NL = String.fromCharCode(10), B = String.fromCharCode(92);
  const img = ["D:", "Document", "名稱核對-1.jpg"].join(B);
  fs.writeFileSync(f, JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-11-23T06:12:00Z", message: { content: [{ type: "tool_use", name: "SendUserFile", input: { files: [img], caption: "名稱核對圖" } }], stop_reason: "tool_use" } }) + NL);
  const tl = createTimeline({ db: new DatabaseSync(":memory:"), convSessions: () => [{ key: "s", file: f, provider: "claude" }] });
  await tl.refresh("claude:x");
  const items = tl.page("claude:x", {}).items.filter((x) => x.kind === "text");
  assert.deepEqual(items.map((x) => [x.role, x.text, x.toolCount]), [["assistant", ["名稱核對圖", "傳送檔案：" + img].join(NL), 1]]);
});
