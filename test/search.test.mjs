import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { searchConversations } from "../src/app/search.mjs";

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, at TEXT, role TEXT, kind TEXT, text TEXT)");
const add = db.prepare("INSERT INTO tl_items VALUES (?,?,?,?,?,?)");
add.run("claude:A", 1, "2026-12-17T13:00:00.000Z", "assistant", "text", "LINE 聊天紀錄已備份到雲端");
add.run("codex:B", 1, "2026-12-17T13:10:00.000Z", "assistant", "text", "LINE 捷徑的說明");
add.run("codex:C", 1, "2026-11-01T13:00:00.000Z", "assistant", "text", "LINE 很久以前備份");
add.run("agy:D", 1, "2026-12-17T13:20:00.000Z", "assistant", "text", "進度 100% 完成");
const now = Date.parse("2026-12-17T15:00:00Z");

test("多個關鍵字都要出現，且只看期限內", () => {
  assert.deepEqual(searchConversations(db, { q: "LINE 備份", now }).items.map((c) => c.conversation), ["claude:A"]);
  assert.deepEqual(searchConversations(db, { q: "LINE 備份", days: 90, now }).items.map((c) => c.conversation), ["claude:A", "codex:C"]);
});
test("% 與 _ 當一般字元；空字串回錯誤", () => {
  assert.deepEqual(searchConversations(db, { q: "0%", now }).items.map((c) => c.conversation), ["agy:D"]);
  assert.equal(searchConversations(db, { q: "_", now }).items.length, 0);
  assert.ok(searchConversations(db, { q: "  ", now }).error);
});
