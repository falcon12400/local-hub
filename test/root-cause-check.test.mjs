import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createRootCauseCheck, verdictOf } from "../src/app/root-cause-check.mjs";

const C = "claude:試行";
function setup(commits = []) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, role TEXT, kind TEXT, at TEXT, text TEXT, final INTEGER)");
  let seq = 0; const sent = [];
  const add = (role, text) => db.prepare("INSERT INTO tl_items VALUES (?, ?, ?, 'text', ?, ?, ?)").run(C, ++seq, role, new Date(1e12 + seq * 1000).toISOString(), text, role === "assistant" ? 1 : 0);
  const rc = createRootCauseCheck({ db, config: () => ({ conversations: [C] }), subjects: async () => commits, remind: async (id, t) => sent.push(t) });
  return { add, sent, check: rc.check };
}
const run = async (user, reply, commits) => { const s = setup(commits); await s.check(); s.add("user", user); s.add("assistant", reply); await s.check(); return s.sent; };

test("判讀結案標示", () => {
  assert.equal(verdictOf("✅ 已根治（證據：重跑當初的狀況沒再發生）"), "cured");
  assert.equal(verdictOf("✅ 已根治"), "cured-without-evidence");
  assert.equal(verdictOf("🩹 這次處理了，下次還會（還缺：要人手動換）"), "handled");
  assert.equal(verdictOf("> ✅ 已根治（證據：引用別人的話）"), null);
  assert.equal(verdictOf("修好了"), null);
});

test("有 fix commit、沒標示 → 問一次；有標示 → 不問", async () => {
  assert.equal((await run("傳檔案會失敗", "修好了\n🏁 執行：已完成", ["fix(agy): x"])).length, 1);
  assert.equal((await run("傳檔案會失敗", "🩹 這次處理了，下次還會（還缺：y）\n⏰ 追蹤：2026-12-20 08:00｜確認 y 是否改善\n🏁 執行：已完成", ["fix: x"])).length, 0);
  const noFollow = await run("傳檔案會失敗", "🩹 這次處理了，下次還會（還缺：y）\n🏁 執行：已完成", ["fix: x"]);
  assert.equal(noFollow.length, 1); assert.match(noFollow[0], /⏰ 追蹤：/); // 標 🩹 沒給追蹤行 → 提醒補格式
  assert.equal((await run("傳檔案會失敗", "✅ 已根治（證據：重現沒再發生）", ["perf: a", "fix: x"])).length, 0);
});

test("說根治但沒證據 → 問", async () => {
  const sent = await run("又壞了", "✅ 已根治\n🏁 執行：已完成", []);
  assert.equal(sent.length, 1); assert.match(sent[0], /沒寫證據/);
});

test("聊天、查資料、新功能不問；進行中不問", async () => {
  assert.equal((await run("有別人的做法嗎", "有三種", [])).length, 0);
  assert.equal((await run("加一個排序", "做好了", ["feat: 排序"])).length, 0);
  assert.equal((await run("傳檔案會失敗", "正在查\n🏁 執行：進行中", ["fix: x"])).length, 0);
});

test("🐛 回報沒有 commit 也問；平台訊息不算觸發來源，往前找真正那則", async () => {
  assert.equal((await run("[local-hub #1]【程式代轉】🐛 傳檔認不出我", "處理好了", [])).length, 1);
  const s = setup([]); await s.check();
  s.add("user", "🐛 送不出去"); s.add("user", "【平台例行訊息】重啟完成"); s.add("assistant", "好了"); await s.check();
  assert.equal(s.sent.length, 1);
});

test("同一則只問一次；上線前的舊回覆不問", async () => {
  const s = setup(["fix: x"]);
  s.add("user", "壞了"); s.add("assistant", "修好了"); await s.check();
  assert.equal(s.sent.length, 0);
  s.add("user", "又壞了"); s.add("assistant", "修好了"); await s.check(); await s.check();
  assert.equal(s.sent.length, 1);
});

test("同一則使用者訊息之後已經答過（✅／🩹／不適用），後面的回覆不再問", async () => {
  for (const answer of ["✅ 已根治（證據：重現沒再發生）\n🏁 執行：已完成", "不適用\n🏁 執行：已完成", "🩹 這次處理了，下次還會（還缺：y）\n⏰ 追蹤：2026-12-20 08:00｜確認 y\n🏁 執行：已完成"]) {
    const s = setup(["fix: x"]); await s.check();
    s.add("user", "請持續進行");
    s.add("assistant", "做好了\n🏁 執行：已完成"); await s.check();
    assert.equal(s.sent.length, 1);
    s.add("user", "【根因檢核】這次是有人反映問題…"); s.add("assistant", answer); await s.check();
    for (let i = 0; i < 3; i++) { s.add("user", "[local-hub #9]【平台例行訊息（使用者授權的流程）】📢【平台檢測，不用回覆】…"); s.add("assistant", "知道了\n🏁 執行：需要使用者處理"); await s.check(); }
    assert.equal(s.sent.length, 1, answer);
  }
});
