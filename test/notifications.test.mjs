import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createNotifications } from "../src/app/notifications.mjs";

function make(extra = {}) {
  let t = Date.parse("2026-11-28T10:00:00Z");
  const db = new DatabaseSync(":memory:");
  const n = createNotifications({ db, now: () => t, lastUserAt: () => "2026-11-28T09:55:00Z", lastReply: () => ({ full: "做好了\n🏁 執行：已完成", summary: "做好了" }), ...extra });
  return { n, tick: (ms) => { t += ms; }, dev: { id: "dev_a", created_at: "2026-11-28T00:00:00.000Z" } };
}

test("普通忙碌不產生通知；忙超過 30 秒後停下來才產生 done，且只一次", () => {
  const { n, tick, dev } = make();
  n.observe([{ id: "claude:A", title: "A", state: "busy" }]); tick(10000);
  n.observe([{ id: "claude:A", title: "A", state: "idle" }]); // 只忙 10 秒
  assert.equal(n.list(dev).items.length, 0);
  n.observe([{ id: "claude:A", title: "A", state: "busy" }]); tick(60000);
  assert.equal(n.observe([{ id: "claude:A", title: "A", state: "idle" }]).length, 1);
  assert.equal(n.observe([{ id: "claude:A", title: "A", state: "idle" }]).length, 0);
  const l = n.list(dev);
  assert.deepEqual([l.items[0].type, l.items[0].summary, l.unreadTotal, l.unreadByConversation["claude:A"]], ["done", "做好了", 1, 1]);
});

test("使用者很久沒傳訊的對話（例如平台自動叫醒）不通知", () => {
  const { n, tick, dev } = make({ lastUserAt: () => "2026-11-27T01:00:00Z" });
  n.observe([{ id: "claude:B", state: "busy" }]); tick(60000);
  n.observe([{ id: "claude:B", state: "idle" }]);
  assert.equal(n.list(dev).items.length, 0);
});

test("代理明確通知；標記已讀（ids／對話／全部）每台裝置各自計算", () => {
  const { n, dev } = make();
  const other = { id: "dev_b", created_at: "2026-11-28T00:00:00.000Z" };
  const a = n.add({ conversationId: "claude:C", summary: "請看結果", status: "已完成" }).id;
  n.add({ conversationId: "claude:D", summary: "另一個", status: "已完成" });
  assert.equal(n.list(dev).unreadTotal, 2);
  assert.equal(n.markRead(dev, { ids: [a] }).unreadTotal, 1);
  assert.equal(n.list(other).unreadTotal, 1); // 已讀所有裝置共用
  assert.equal(n.markRead(other, { conversationId: "claude:D" }).unreadTotal, 0);
  assert.equal(n.list(dev).unreadTotal, 0);
  assert.equal(n.list(dev, { unreadOnly: true }).items.length, 0);
  assert.ok(n.markRead(dev, {}).error);
  assert.ok(n.add({ conversationId: "x", summary: "" }).error);
});

test("執行狀態控制碼：進行中不通知；需要使用者處理＝attention；代理通知必須宣告狀態", () => {
  const mk = (text) => make({ lastReply: () => ({ full: text, summary: "摘要" }) });
  { const { n, tick, dev } = mk("做到一半\n🏁 執行：進行中\n📝 記憶：無");
    n.observe([{ id: "claude:F", state: "busy" }]); tick(60000); n.observe([{ id: "claude:F", state: "idle" }]);
    assert.equal(n.list(dev).items.length, 0); }
  { const { n, tick, dev } = mk("請決定\n🏁 執行：需要使用者處理");
    n.observe([{ id: "claude:G", state: "busy" }]); tick(60000); n.observe([{ id: "claude:G", state: "idle" }]);
    assert.equal(n.list(dev).items[0].type, "attention"); }
  { const { n, dev } = make();
    assert.match(n.add({ conversationId: "claude:H", summary: "進度", status: "進行中" }).error, /進行中/);
    assert.ok(n.add({ conversationId: "claude:H", summary: "進度" }).error);
    assert.ok(n.add({ conversationId: "claude:H", summary: "好了", status: "已完成" }).id);
    assert.equal(n.add({ conversationId: "claude:H", summary: "請處理", status: "需要使用者處理" }).id > 0, true);
    assert.deepEqual(n.list(dev).items.map((x) => x.type), ["agent", "attention"]); }
  assert.equal(make().n.parseStatus("a\n🏁 執行：進行中\n🏁 執行：已完成"), "done");
});

test("代理通知（舊測試）需要 status", () => {
  const { n } = make();
  assert.ok(n.add({ conversationId: "claude:Z", summary: "x", status: "已完成" }).id);
});

test("共用未讀：後配對的裝置看到的未讀數與其他裝置一致", () => {
  const { n, dev } = make();
  n.add({ conversationId: "claude:E", summary: "舊的", status: "已完成" });
  const late = { id: "dev_c", created_at: "2026-11-28T23:00:00.000Z" };
  assert.equal(n.list(late).unreadTotal, n.list(dev).unreadTotal);
  assert.equal(n.list(late).unreadTotal, 1);
});
