import { test } from "node:test";
import assert from "node:assert/strict";
import { codexCheckEffort } from "../src/codex/adapter.mjs";

const models = async () => [{ id: "a", efforts: ["low", "medium", "high"] }, { id: "b", efforts: ["low"] }];
const open = (error) => () => ({ call: async () => (error ? { error: { message: error } } : { result: {} }), close: async () => {} });

test("支援的強度、writer 空著 → 可以設", async () => {
  assert.deepEqual(await codexCheckEffort("t", "high", "a", { models, open: open() }), { ok: true });
});
test("模型不支援或空值 → 400，不碰 thread", async () => {
  const never = () => { throw new Error("不該開 app-server"); };
  assert.equal((await codexCheckEffort("t", "high", "b", { models, open: never })).code, 400);
  assert.equal((await codexCheckEffort("t", "", "a", { models, open: never })).code, 400);
  assert.equal((await codexCheckEffort("t", "bogus", null, { models, open: never })).code, 400);
});
test("桌面 App 佔著 writer → 409；其他錯誤 → 502", async () => {
  assert.equal((await codexCheckEffort("t", "low", "a", { models, open: open("thread has an active writer") })).code, 409);
  assert.equal((await codexCheckEffort("t", "low", "a", { models, open: open("boom") })).code, 502);
});
