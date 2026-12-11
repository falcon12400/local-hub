import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createResponseWatch } from "../src/app/response-watch.mjs";

const T0 = Date.parse("2026-12-11T00:00:00Z");
const msg = (id, over = {}) => ({ id, origin: "user", target: "claude:甲", source: "手機", status: "delivered", text: "做這個", created_at: new Date(T0).toISOString(), delivered_at: new Date(T0).toISOString(), ...over });
const mk = (over = {}) => {
  const sent = [], notes = []; let t = T0;
  const w = createResponseWatch({ db: new DatabaseSync(":memory:"), config: () => ({ stewards: ["claude:總管", "codex:備援"] }), rows: () => over.rows || [], isDraining: () => over.draining || false,
    replied: async () => over.replied || false, quotaNotice: async (id) => (over.exhausted?.includes(id) ? "⚠ 額度用完，15:00 恢復" : null),
    notifyUser: (id, text) => notes.push([id, text]), tell: (id, text) => sent.push([id, text]), now: () => t });
  return { w, sent, notes, at: (min) => { t = T0 + min * 60000; } };
};
const conv = (id, state = "idle", extra = {}) => ({ id, state, busy: state === "busy", ...extra });

test("停在確認視窗超過 1 分鐘通知使用者一次，不需要有訊息在等", async () => {
  const { w, notes, at } = mk();
  const all = [conv("claude:甲", "waiting", { waitingFor: "permission prompt" })];
  await w.check(all); assert.equal(notes.length, 0);
  at(2); await w.check(all); await w.check(all);
  assert.equal(notes.length, 1); assert.match(notes[0][1], /停在確認視窗/);
});

test("送到沒回應：10 分鐘後交給總管，只一次；有回應、忙碌中就不吵", async () => {
  const a = mk({ rows: [msg(1)] });
  a.at(9); await a.w.check([conv("claude:甲")]); assert.equal(a.sent.length, 0);
  a.at(11); await a.w.check([conv("claude:甲")]); await a.w.check([conv("claude:甲")]);
  assert.equal(a.sent.length, 1); assert.equal(a.sent[0][0], "claude:總管"); assert.match(a.sent[0][1], /訊息 #1 已 11 分鐘送達但沒有回應/);
  const b = mk({ rows: [msg(2)], replied: true }); b.at(11); await b.w.check([conv("claude:甲")]); assert.equal(b.sent.length, 0);
  const c = mk({ rows: [msg(3)] }); c.at(11); await c.w.check([conv("claude:甲", "busy")]); assert.equal(c.sent.length, 0);
});

test("額度用完平台自己告知；總管不能用就換下一個；排空中不報；通知類訊息不追", async () => {
  const a = mk({ rows: [msg(1, { origin: "agent", source: "乙", text: "❓請問" })], exhausted: ["claude:甲"] });
  a.at(11); await a.w.check([conv("claude:甲")]);
  assert.deepEqual(a.sent.map((s) => s[0]), ["乙"]); assert.match(a.sent[0][1], /恢復/);
  const b = mk({ rows: [msg(2)], exhausted: ["claude:總管"] }); b.at(11); await b.w.check([conv("claude:甲")]);
  assert.equal(b.sent[0][0], "codex:備援");
  const c = mk({ rows: [msg(3, { status: "queued", delivered_at: null })], draining: true }); c.at(6); await c.w.check([conv("claude:甲")]); assert.equal(c.sent.length + c.notes.length, 0);
  const d = mk({ rows: [msg(4, { origin: "agent", text: "📢通知" })] }); d.at(11); await d.w.check([conv("claude:甲")]); assert.equal(d.sent.length + d.notes.length, 0);
});
