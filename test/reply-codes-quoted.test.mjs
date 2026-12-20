import test from "node:test";
import assert from "node:assert/strict";
import { parseCodes, executionFromReply } from "../src/app/reply-codes.mjs";
const state = (text) => executionFromReply({ text }).state;

test("程式碼區塊與引用裡的控制碼不算數（#3275）", () => {
  assert.equal(state("格式：\n```\n🏁 執行：已完成\n```\n我還沒開始做"), "unknown");
  assert.equal(state("> 🏁 執行：已完成\n這是別人說的"), "unknown");
  assert.equal(state("🏁 執行：需要使用者處理\n範例：\n```\n🏁 執行：已完成\n```"), "needs-user");
  assert.equal(parseCodes("```\n📝 共用記憶：範例\n```\n> 📝 共用記憶：別人寫的").memory.present, false);
});
test("記憶值留空不會吃到下一行；粗體與句號結尾的狀態值認得", () => {
  assert.equal(parseCodes("📝 記憶：\n🏁 執行：已完成").memory.present, false);
  assert.equal(state("**🏁 執行：已完成**"), "completed");
  assert.equal(state("🏁 執行：已完成。"), "completed");
  assert.equal(state("做完了\n📝 記憶：無\n🏁 執行：進行中"), "working");
});
