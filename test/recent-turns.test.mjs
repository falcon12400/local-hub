import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { recentTurns } from "../src/lifecycle/recent-turns.mjs";

function mk(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, at TEXT, role TEXT, kind TEXT, text TEXT)");
  const ins = db.prepare("INSERT INTO tl_items VALUES (?,?,?,?,?,?)");
  rows.forEach((r, i) => ins.run("claude:x", i + 1, "2026-12-18T00:00:00Z", r[0], r[1] || "text", r[2]));
  return db;
}

test("取最近原文：保留順序、略過純確認與平台例行訊息", () => {
  const db = mk([["user", "text", "請修代選"], ["assistant", "text", "好，我查"], ["user", "text", "OK"], ["user", "text", "【平台例行訊息】根因檢核"], ["assistant", "text", "已修好"], ["assistant", "tool", "不該出現"]]);
  const r = recentTurns(db, "claude:x");
  assert.equal(r.count, 3);
  assert.match(r.text, /seq 1.*使用者\] 請修代選/);
  assert.ok(r.text.indexOf("好，我查") < r.text.indexOf("已修好"));
  assert.doesNotMatch(r.text, /OK|根因檢核|不該出現/);
  assert.equal(r.fromSeq, 1); assert.equal(r.toSeq, 5);
});

test("字數預算：從尾端保留最新的，超出就丟舊的；單則過長會截斷並指向 seq", () => {
  const db = mk([["user", "text", "舊".repeat(500)], ["assistant", "text", "中".repeat(500)], ["user", "text", "新".repeat(2000)]]);
  const r = recentTurns(db, "claude:x", { maxChars: 1500, perItem: 800 });
  assert.match(r.text, /新+…（後略/);
  assert.doesNotMatch(r.text, /舊/);
  assert.equal(r.toSeq, 3);
});

test("沒有資料或資料表不存在不會丟例外", () => {
  assert.equal(recentTurns(mk([]), "claude:x").count, 0);
  assert.equal(recentTurns(new DatabaseSync(":memory:"), "claude:x").text, "");
});
