import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createCtxSummary } from "../src/app/ctx-summary.mjs";
import { createCtxSummarizer, parseOps, buildPrompt } from "../src/app/ctx-summarizer.mjs";

function setup(n = 10) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, at TEXT, role TEXT, kind TEXT, text TEXT)");
  const ins = db.prepare("INSERT INTO tl_items VALUES ('c', ?, '2026-12-18T00:00:00Z', ?, 'text', ?)");
  for (let i = 1; i <= n; i++) ins.run(i, i % 2 ? "user" : "assistant", i === 1 ? "規則：不用表格" : `訊息 ${i}`);
  const store = createCtxSummary({ db });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-"));
  return { db, store, stateFile: path.join(dir, "s.json") };
}

test("parseOps：容忍前後多餘文字；壞掉的回錯誤", () => {
  assert.deepEqual(parseOps('好的\n{"ops":[{"op":"set_handoff","text":"x"}]}\n').ops.length, 1);
  assert.ok(parseOps("沒有 json").error);
  assert.ok(parseOps('{"ops":"no"}').error);
  assert.match(buildPrompt(null, [{ seq: 1, role: "user", text: "嗨" }]), /\[seq 1・使用者\] 嗨/);
});

test("影子模式：累積夠多且閒置才寫；成功套用並前進涵蓋；冷卻中不重複", async () => {
  const { db, store, stateFile } = setup(10);
  let calls = 0, t = Date.parse("2026-12-18T10:00:00Z");
  const submit = async () => { calls++; return { code: 200, body: { text: '{"ops":[{"op":"add_pinned","text":"不用表格","authority":"user","seq":1},{"op":"set_handoff","text":"進行中"}]}' } }; };
  const s = createCtxSummarizer({ db, store, submit, stateFile, now: () => t, config: () => ({ convs: ["c"] }) });
  const fresh = [{ id: "c", lastActivityAt: new Date(t - 60_000).toISOString() }];
  assert.equal(await s.tick(fresh, { force: true }), null);      // 還在活躍（閒置不足 10 分鐘）
  const idle = [{ id: "c", lastActivityAt: new Date(t - 20 * 60_000).toISOString() }];
  const r = await s.tick(idle, { force: true });
  assert.equal(r.ok, true); assert.equal(calls, 1);
  assert.equal(store.get("c").coveredSeq, 10); assert.equal(store.get("c").pinned.length, 1);
  assert.equal(await s.tick(idle, { force: true }), null);       // 沒有新訊息／冷卻
});

test("失敗不會重試迴圈：連續失敗達上限就停；壞 JSON 與驗證失敗都算失敗且不改摘要", async () => {
  const { db, store, stateFile } = setup(10);
  let t = Date.parse("2026-12-18T10:00:00Z"), calls = 0;
  const submit = async () => { calls++; return { code: 200, body: { text: calls === 1 ? "亂回" : '{"ops":[{"op":"add_pinned","text":"x","seq":999}]}' } }; };
  const s = createCtxSummarizer({ db, store, submit, stateFile, now: () => t, config: () => ({ convs: ["c"], cooldownMin: 0, maxFailures: 2 }) });
  const idle = [{ id: "c", lastActivityAt: new Date(t - 3600_000).toISOString() }];
  assert.equal((await s.tick(idle, { force: true })).ok, false);
  assert.equal((await s.tick(idle, { force: true })).ok, false);
  assert.equal(await s.tick(idle, { force: true }), null);       // 已達 maxFailures，不再呼叫
  assert.equal(calls, 2); assert.equal(store.get("c"), null);
});

test("每日上限", async () => {
  const { db, store, stateFile } = setup(10);
  let t = Date.parse("2026-12-18T10:00:00Z"), calls = 0;
  const s = createCtxSummarizer({ db, store, submit: async () => { calls++; return { code: 200, body: { text: '{"ops":[]}' } }; }, stateFile, now: () => t, config: () => ({ convs: ["c"], cooldownMin: 0, dailyMax: 1, minNew: 1 }) });
  const idle = [{ id: "c", lastActivityAt: new Date(t - 3600_000).toISOString() }];
  await s.tick(idle, { force: true });
  db.prepare("INSERT INTO tl_items VALUES ('c', 11, 'x', 'user', 'text', '新')").run();
  const r = await s.tick(idle, { force: true });
  assert.equal(calls, 1); assert.match(r.skipped, /上限/);
});

test("prompt 不超過 8000 字：訊息很長時只取一部分，其餘下次接著", async () => {
  const { db, store, stateFile } = setup(2);
  const ins = db.prepare("INSERT INTO tl_items VALUES ('c', ?, 'x', 'user', 'text', ?)");
  for (let i = 3; i <= 30; i++) ins.run(i, "長".repeat(700));
  let len = 0, t = Date.parse("2026-12-18T10:00:00Z");
  const s = createCtxSummarizer({ db, store, submit: async (b) => { len = b.prompt.length; return { code: 200, body: { text: '{"ops":[]}' } }; }, stateFile, now: () => t, config: () => ({ convs: ["c"], inputChars: 30000 }) });
  const r = await s.tick([{ id: "c", lastActivityAt: new Date(t - 3600_000).toISOString() }], { force: true });
  assert.equal(r.ok, true); assert.ok(len <= 7800, `prompt ${len}`);
  assert.ok(store.get("c").coveredSeq < 30);
});

test("落後太多時從最近 maxBackfill 則開始，不從頭補", async () => {
  const { db, store, stateFile } = setup(2);
  const ins = db.prepare("INSERT INTO tl_items VALUES ('c', ?, 'x', 'user', 'text', ?)");
  for (let i = 3; i <= 200; i++) ins.run(i, `訊息 ${i}`);
  let first = null, t = Date.parse("2026-12-18T10:00:00Z");
  const s = createCtxSummarizer({ db, store, submit: async (b) => { first = (b.prompt.match(/\[seq (\d+)/) || [])[1]; return { code: 200, body: { text: '{"ops":[]}' } }; }, stateFile, now: () => t, config: () => ({ convs: ["c"], maxBackfill: 20 }) });
  await s.tick([{ id: "c", lastActivityAt: new Date(t - 3600_000).toISOString() }], { force: true });
  assert.ok(Number(first) > 170, `起點 ${first}`);
});
