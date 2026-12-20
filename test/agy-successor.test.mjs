import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureAgyHiddenStore, agyChain, resolveAgyId, setAgySuccessor, agyBusy, agyCanonical, agyRecover, AGY_DEAD_RE, agyMediaLoad, agyMaybePrevent, agyNotesFile, agyHandoffPrompt, setAgyRecoveryHooks } from "../src/agy/adapter.mjs";

const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222", C = "33333333-3333-3333-3333-333333333333";

test("接續對話：沒設定就是自己；設定後項目 id 解析到鏈尾；可串多層、防循環", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "succ-"));
  configureAgyHiddenStore(path.join(d, "hidden-agy-conversations.json"));
  assert.deepEqual(agyChain(A), [A]); assert.equal(resolveAgyId(A), A);
  setAgySuccessor(A, B);
  assert.deepEqual(agyChain(A), [A, B]); assert.equal(resolveAgyId(A), B); assert.equal(resolveAgyId(B), B);
  setAgySuccessor(B, C);
  assert.deepEqual(agyChain(A), [A, B, C]);
  setAgySuccessor(C, A); // 循環：不會無限迴圈
  assert.ok(agyChain(A).length <= 3);
  assert.equal(agyBusy(A), false);
  assert.throws(() => setAgySuccessor(A, A));
  assert.throws(() => setAgySuccessor("bad", B));
  assert.ok(fs.existsSync(path.join(d, "agy-successors.json")));
});

test("接手的新對話 id 換回項目 id（傳檔、受控工作、永久編號用）", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "succ-"));
  configureAgyHiddenStore(path.join(d, "hidden-agy-conversations.json"));
  setAgySuccessor(A, B); setAgySuccessor(B, C);
  assert.equal(agyCanonical(`agy:${C}`), `agy:${A}`);
  assert.equal(agyCanonical(`agy:${A}`), `agy:${A}`);
  assert.equal(agyCanonical("claude:x"), "claude:x");
});

const fresh = () => configureAgyHiddenStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "succ-")), "hidden-agy-conversations.json"));
const dead = { status: "failed", detail: "error: agent executor error: generating and executing: resolving message[240] media: mediaresolve: request inline media" };

test("壞死判定：只認不會自己好的錯誤", () => {
  assert.ok(AGY_DEAD_RE.test(dead.detail));
  for (const s of ["quota exceeded", "agy 結束代碼 1", "connection reset", "timeout"]) assert.ok(!AGY_DEAD_RE.test(s));
});

test("對話壞死：自動開新對話、接上同一個項目、原訊息帶過去；再壞一次（換過之後）也接在同一個項目", async () => {
  fresh();
  let t = 1e12, next = B, prompts = [];
  const create = async (text) => { prompts.push(text); return { ok: true, id: next, done: Promise.resolve({ status: "replied", reply: "好了" }) }; };
  const r = await agyRecover(A, A, "幫我改首頁", {}, dead, { create, now: () => t });
  assert.equal(r.status, "replied"); assert.match(r.reply, /自動換新/);
  assert.match(prompts[0], /幫我改首頁/); assert.match(prompts[0], new RegExp(A));
  assert.equal(resolveAgyId(A), B); assert.equal(agyCanonical(`agy:${B}`), `agy:${A}`);
  t += 3600000; next = C;
  await agyRecover(A, B, "下一件", {}, dead, { create, now: () => t });
  assert.equal(resolveAgyId(A), C); assert.equal(agyCanonical(`agy:${C}`), `agy:${A}`);
});

test("對話壞死：同時兩則訊息只開一個新對話，另一則改送新對話", async () => {
  fresh();
  const A2 = "44444444-4444-4444-4444-444444444444";
  let creates = 0, resent = [];
  const create = async () => { creates++; await new Promise((r) => setTimeout(r, 30)); return { ok: true, id: B, done: Promise.resolve({ status: "replied", reply: "ok" }) }; };
  const resend = async (id, text) => { resent.push(text); return { status: "replied", reply: "resent" }; };
  const deps = { create, resend };
  await Promise.all([agyRecover(A2, A2, "一", {}, dead, deps), agyRecover(A2, A2, "二", {}, dead, deps)]);
  assert.equal(creates, 1); assert.deepEqual(resent, ["二"]);
});

test("對話壞死：開新對話失敗就如實回報；30 分鐘內不會連續開新對話", async () => {
  fresh();
  const A3 = "55555555-5555-5555-5555-555555555555", N = "66666666-6666-6666-6666-666666666666";
  const bad = await agyRecover(A3, A3, "x", {}, dead, { create: async () => ({ ok: false, detail: "沒有額度" }) });
  assert.equal(bad.status, "failed"); assert.match(bad.detail, /沒有額度/); assert.equal(resolveAgyId(A3), A3);
  let creates = 0;
  const create = async () => { creates++; return { ok: true, id: N, done: Promise.resolve(dead) }; };
  await agyRecover(A3, A3, "x", {}, dead, { create });
  const again = await agyRecover(A3, N, "x", {}, dead, { create });
  assert.equal(creates, 1); assert.match(again.detail, /不再自動換/);
});

test("量內嵌媒體：只算上次整理（CHECKPOINT）之後的圖", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agyhome-")), id = "77777777-7777-7777-7777-777777777777";
  const dir = path.join(home, "brain", id, ".system_generated", "logs"); fs.mkdirSync(dir, { recursive: true });
  const img = (n, size) => { const f = path.join(home, n); fs.writeFileSync(f, Buffer.alloc(size)); return { uri: "file:///" + f.replace(/\\/g, "/").replace(/^\//, "") }; };
  const rows = [{ media: [img("a.png", 5000)] }, { type: "CHECKPOINT" }, { media: [img("b.png", 700)] }, { media: [img("c.png", 300)] }];
  fs.writeFileSync(path.join(dir, "transcript_full.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.equal(agyMediaLoad(id, { home }), 1000);
});

test("預防：快滿了先請舊對話寫筆記，再開新對話接上並通知；沒滿不動", async () => {
  fresh();
  const E = "88888888-8888-8888-8888-888888888888", E2 = "99999999-9999-9999-9999-999999999999";
  const sent = [], notes = [];
  setAgyRecoveryHooks({ notify: (x) => notes.push(x), memoryFile: () => "D:/記憶/某專案.md" });
  const send = async (id, text) => { sent.push([id, text]); return { status: "replied", reply: "ok" }; };
  let prompt = "";
  const create = async (text, o) => { prompt = text; assert.ok(o.match && text.includes(o.match)); return { ok: true, id: E2, done: Promise.resolve({ status: "replied", reply: "接手了" }) }; };
  assert.equal(agyMaybePrevent(E, E, {}, { load: () => 1024, send, create }), null);
  const job = agyMaybePrevent(E, E, {}, { load: () => 20 * 2 ** 20, send, create });
  assert.equal(agyBusy(E), true); // 換的期間算忙碌，新訊息排在後面
  await job;
  assert.equal(sent.length, 1); assert.equal(sent[0][0], E); assert.ok(sent[0][1].includes(agyNotesFile(E)));
  assert.match(prompt, /D:\/記憶\/某專案\.md/); assert.match(prompt, /接著做/);
  assert.equal(resolveAgyId(E), E2);
  assert.deepEqual(notes, [{ entryId: E, ok: true, preventive: true }]);
  setAgyRecoveryHooks();
});
