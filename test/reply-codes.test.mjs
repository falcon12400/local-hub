import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { REPLY_CODES, parseCodes, checkReply, missingPolicy, reminderText, renderRules, describeCodes } from "../src/app/reply-codes.mjs";
import { createNotifications } from "../src/app/notifications.mjs";

test("註冊表：記憶與執行狀態都登記，必填、有規則文字", () => {
  assert.deepEqual(REPLY_CODES.map((c) => c.id), ["memory", "status"]);
  assert.ok(REPLY_CODES.every((c) => c.required && c.rule && c.fix));
  const rules = renderRules();
  assert.match(rules, /長期記憶的標記/); assert.match(rules, /執行狀態控制碼/);
  assert.ok(describeCodes().every((c) => !("re" in c)));
});

test("解析：記憶旗標與執行狀態；取最後一個值；不認得的值＝invalid", () => {
  const p = parseCodes("做完了\n🏁 執行：進行中\n🏁 執行：已完成\n📝 共用記憶：偏好A\n📝 記憶：無");
  assert.deepEqual([p.status.value, p.status.valid, p.memory.present, p.memory.values.length], ["已完成", true, true, 2]);
  assert.equal(parseCodes("🏁 執行：做完啦").status.valid, false);
});

test("漏寫判斷：只算適用的對話；缺什麼說什麼", () => {
  assert.deepEqual(checkReply("好了\n🏁 執行：已完成\n📝 記憶：無", "claude:A"), []);
  assert.deepEqual(checkReply("好了\n📝 記憶：無", "claude:A").map((p) => [p.id, p.reason]), [["status", "missing"]]);
  assert.deepEqual(checkReply("好了\n🏁 執行：做完啦", "claude:A").map((p) => [p.id, p.reason]), [["memory", "missing"], ["status", "invalid"]]);
  // memory 只適用 Claude；status 適用 Claude、Codex、Antigravity（使用者 #787）
  assert.deepEqual(checkReply("沒寫任何東西", "codex:abc").map((p) => p.id), ["status"]);
  assert.deepEqual(checkReply("沒寫任何東西", "agy:abc").map((p) => p.id), ["status"]);
  assert.deepEqual(checkReply("好了\n🏁 執行：已完成", "codex:abc"), []);
  assert.deepEqual(checkReply("沒寫任何東西", "claude:abc").map((p) => p.id), ["memory", "status"]);
  const pol = missingPolicy(checkReply("好了\n📝 記憶：無", "claude:A"));
  assert.deepEqual(pol, { remind: true, suppressDone: true });
  assert.deepEqual(missingPolicy(checkReply("好了\n🏁 執行：已完成", "claude:A")), { remind: true, suppressDone: false });
  assert.match(reminderText(checkReply("x", "claude:A"), "11-28 10:00"), /記憶旗標[\s\S]*執行狀態[\s\S]*每一則回覆/);
});

test("通知：必填控制碼漏寫或寫錯時不發完成通知（不視為完成）；補齊才通知", () => {
  let t = Date.parse("2026-11-28T10:00:00Z"); let text = "好了\n📝 記憶：無";
  const n = createNotifications({ db: new DatabaseSync(":memory:"), now: () => t, lastUserAt: () => "2026-11-28T09:55:00Z", lastReply: () => ({ full: text, summary: "好了" }) });
  const dev = { id: "d", created_at: "2026-11-28T00:00:00.000Z" };
  const cycle = (id) => { n.observe([{ id, state: "busy" }]); t += 60000; return n.observe([{ id, state: "idle" }]); };
  assert.equal(cycle("claude:A").length, 0); // 沒寫 🏁
  text = "好了\n🏁 執行：做完啦"; assert.equal(cycle("claude:A").length, 0); // 值不認得
  assert.equal(n.suppressed().length, 2);
  text = "好了\n🏁 執行：已完成"; assert.equal(cycle("claude:A").length, 1);
  assert.equal(n.list(dev).items[0].type, "done");
});

test("Codex／Antigravity：回覆驅動——有效控制碼才通知；漏寫不通知並節流提醒；補寫後才通知；Claude 記憶規則不受影響", async () => {
  let t = Date.parse("2026-11-28T10:00:00Z");
  const items = { "codex:T": [], "agy:G": [] };
  const push = (id, text, final = true) => items[id].push({ seq: items[id].length + 1, role: "assistant", kind: "text", final, text, at: new Date(t).toISOString() });
  const n = createNotifications({ db: new DatabaseSync(":memory:"), now: () => t, lastUserAt: () => "2026-11-28T09:59:00Z", isWorkActive: (id) => id === "codex:T" });
  const dev = { id: "d", created_at: "2026-11-28T00:00:00.000Z" };
  const reminders = [];
  const scan = () => n.scanReplies({ ids: Object.keys(items), page: (id, o) => ({ items: items[id].filter((x) => x.seq > (o.after ?? 0)), hasMore: false }), lastSeq: (id) => items[id].length, remind: async (id, text) => reminders.push([id, text]) });
  await scan(); // 第一次看到：從最新開始
  push("codex:T", "做到一半\n🏁 執行：進行中"); push("agy:G", "做好了\n🏁 執行：已完成"); await scan();
  assert.deepEqual(n.list(dev).items.map((x) => [x.conversationId, x.type]), [["agy:G", "done"]]);
  push("codex:T", "請決定\n🏁 執行：需要使用者處理"); await scan();
  assert.equal(n.list(dev).items.at(-1).type, "attention");
  const before = n.list(dev).items.length;
  push("codex:T", "忘了寫控制碼"); await scan();
  assert.equal(n.list(dev).items.length, before); assert.equal(reminders.length, 1);
  assert.match(reminders[0][1], /執行狀態[\s\S]*規則說明[\s\S]*需要使用者處理/); assert.doesNotMatch(reminders[0][1], /記憶旗標/);
  t += 60000; push("codex:T", "再忘一次"); await scan();
  assert.equal(reminders.length, 1, "節流：6 小時內不再提醒"); assert.equal(n.list(dev).items.length, before);
  t += 60000; push("codex:T", "補上了\n🏁 執行：已完成"); await scan();
  assert.equal(n.list(dev).items.length, before + 1, "原本那則沒通知過，補寫後要通知（#4648）");
  t += 3600000; push("codex:T", "新的工作做完\n🏁 執行：已完成"); await scan();
  assert.equal(n.list(dev).items.length, before + 2);
});

test("不漏也不重複（#4648）：只漏 📝 照樣通知；已通知過的補寫不再通知；沒通知過的補上就通知；提醒後的新工作照常通知", async () => {
  const items = [];
  const push = (role, text) => items.push({ seq: items.length + 1, role, kind: "text", final: role === "assistant", text, at: "2026-12-23T02:00:00Z" });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE notify_scan (conv_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, reminded_at TEXT)"); // 舊資料庫要能升級
  const make = () => createNotifications({ db, now: () => Date.parse("2026-12-23T02:01:00Z"), lastUserAt: () => "2026-12-23T01:59:00Z" });
  let n = make();
  const dev = { id: "d", created_at: "2026-11-28T00:00:00.000Z" };
  const scan = async () => { await n.scanReplies({ ids: ["claude:A"], page: (_, o) => ({ items: items.filter((x) => x.seq > (o.after ?? 0)), hasMore: false }), lastSeq: () => items.length, remind: () => null }); return n.list(dev).items; };
  const reminder = "【回覆控制碼】你剛才那則回覆最後缺少或寫錯控制碼。";
  await scan();
  push("user", "做這個"); push("assistant", "做好了甲\n🏁 執行：已完成");
  let l = await scan(); assert.equal(l.length, 1, "只漏 📝：照樣通知"); assert.equal(l[0].summary, "做好了甲");
  push("platform", reminder); await scan(); n = make(); // 提醒和補寫分兩次掃、中間平台重啟
  push("assistant", "📝 記憶：無\n🏁 執行：已完成"); assert.equal((await scan()).length, 1, "已通知過：補寫不重複");
  push("user", "再做"); push("assistant", "做好了乙\n📝 記憶：無"); assert.equal((await scan()).length, 1, "漏 🏁：先不通知");
  push("platform", reminder); push("assistant", "📝 記憶：無\n🏁 執行：需要使用者處理");
  l = await scan(); assert.equal(l.length, 2, "補上 🏁 才通知"); assert.equal(l[1].type, "attention"); assert.equal(l[1].summary, "做好了乙", "摘要用原本那則");
  push("user", "還有丙"); push("platform", reminder); push("assistant", "丙好了\n📝 記憶：無\n🏁 執行：已完成");
  assert.equal((await scan()).length, 3, "使用者有新訊息：不是補寫，要通知");
});

test("未知的主動通知狀態被拒絕並說明允許值", () => {
  const n = createNotifications({ db: new DatabaseSync(":memory:") });
  const r = n.add({ conversationId: "claude:A", summary: "x", status: "做完啦" });
  assert.match(r.error, /已完成.*需要使用者處理/);
});
