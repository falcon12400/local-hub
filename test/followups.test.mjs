import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createFollowups } from "../src/app/followups.mjs";

function mk() {
  const db = new DatabaseSync(":memory:"); let t = Date.parse("2026-12-19T00:00:00Z"); const told = [], notified = [];
  const f = createFollowups({ db, tell: (o, x) => told.push([o, x]), notifyUser: (o, s) => notified.push([o, s]), now: () => t, minTickMs: 0 });
  return { f, told, notified, adv: (ms) => { t += ms; } };
}

test("沒到期不提醒；到期叫醒負責對話；沒結案隔 30 分鐘再提醒；3 次後通知使用者一次", () => {
  const { f, told, notified, adv } = mk();
  const a = f.add({ owner: "claude:甲", dueAt: "2026-12-19T01:00:00Z", text: "對照停頓統計" });
  assert.equal(a.ok, true);
  adv(30 * 60_000); assert.deepEqual(f.tick(), []);
  adv(31 * 60_000); assert.deepEqual(f.tick(), [a.id]); assert.equal(told.length, 1); assert.match(told[0][1], /followup done/); assert.match(told[0][1], /① 已完成[\s\S]*② 還要再等[\s\S]*③ 需要使用者決定/);
  adv(10 * 60_000); assert.deepEqual(f.tick(), []);              // 冷卻中
  adv(30 * 60_000); f.tick(); adv(31 * 60_000); f.tick();
  assert.equal(told.length, 3); assert.equal(notified.length, 1);
  adv(31 * 60_000); f.tick(); assert.equal(notified.length, 1);  // 只通知一次
});

test("結案要寫結論；結案後不再提醒；壞時間被擋；取消", () => {
  const { f, told, adv } = mk();
  const a = f.add({ owner: "o", dueAt: "2026-12-19T00:10:00Z", text: "x" });
  assert.equal(f.add({ owner: "o", dueAt: "不是時間", text: "x" }).ok, false);
  adv(20 * 60_000); f.tick();
  assert.equal(f.done(a.id, "").ok, false);
  assert.equal(f.done(a.id, "改善 80%").ok, true);
  adv(2 * 3600_000); f.tick(); assert.equal(told.length, 1);
  const b = f.add({ owner: "o", dueAt: "2026-12-19T05:00:00Z", text: "y" }); assert.equal(f.cancel(b.id).ok, true);
  assert.equal(f.list("pending").length, 0); assert.equal(f.list("all").length, 2);
});

import { parseFollowupLines, createFollowupScanner } from "../src/app/followups.mjs";
test("parseFollowupLines：台灣時間、多行、引用不算、格式不對不算", () => {
  const t = ["做完了", "⏰ 追蹤：2026-12-20 08:00｜對照停頓統計，改善≥50% 算根治", "- ⏰ 追蹤：2026-12-21 9:05|再看一次", "> ⏰ 追蹤：2026-12-22 08:00｜別人的引用", "⏰ 追蹤：明天｜沒時間格式", "⏰ 追蹤：2026-12-23 08:00｜短"].join("\n");
  const r = parseFollowupLines(t);
  assert.deepEqual(r.map((x) => x.dueAt), ["2026-12-20T08:00:00+08:00", "2026-12-21T09:05:00+08:00"]);
  assert.equal(Date.parse(r[0].dueAt), Date.parse("2026-12-20T00:00:00Z"));
});

test("掃描結案回覆：第一次只設游標不回頭登記；之後新回覆的 ⏰ 行登記一次、不重複", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, role TEXT, kind TEXT, final INTEGER, text TEXT)");
  const ins = db.prepare("INSERT INTO tl_items VALUES ('c', ?, 'assistant', 'text', 1, ?)");
  ins.run(1, "舊的\n⏰ 追蹤：2026-12-20 08:00｜不該被登記的舊事項");
  const f = createFollowups({ db, tell() {}, notifyUser() {}, minTickMs: 0 });
  const sc = createFollowupScanner({ db, followups: f, stripQuoted: (s) => s });
  assert.deepEqual(sc.scan(["c"], { force: true }), []);
  ins.run(2, "新的\n⏰ 追蹤：2026-12-20 08:00｜確認 X 是否改善");
  assert.equal(sc.scan(["c"], { force: true }).length, 1);
  assert.equal(sc.scan(["c"], { force: true }).length, 0);
  assert.equal(f.list("pending").length, 1); assert.equal(f.list("pending")[0].owner, "c");
});
