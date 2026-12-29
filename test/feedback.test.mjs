import test from "node:test";
import assert from "node:assert";
import { createFeedback } from "../src/app/feedback.mjs";

test("問題回報：只送文字、版本、系統；空白、太長、太頻繁會擋", async () => {
  const sent = []; let t = 1_000_000;
  const send = createFeedback({ now: () => t, platform: "win32", fetchFn: async (url, o) => { sent.push(JSON.parse(o.body)); return { ok: true }; } });
  assert.strictEqual((await send("  ", "v1")).ok, false);
  assert.strictEqual((await send("x".repeat(2001), "v1")).ok, false);
  assert.strictEqual((await send("壞掉了", "v0.8.0")).ok, true);
  assert.deepStrictEqual(Object.keys(sent[0].fields).sort(), ["os", "text", "version"]);
  assert.strictEqual((await send("又壞了", "v0.8.0")).ok, false);
  t += 61_000;
  assert.strictEqual((await send("又壞了", "v0.8.0")).ok, true);
});
test("問題回報：伺服器拒絕或斷線回可讀訊息", async () => {
  assert.match((await createFeedback({ fetchFn: async () => ({ ok: false, status: 403 }) })("a")).message, /403/);
  assert.match((await createFeedback({ fetchFn: async () => { throw new Error("x"); } })("a")).message, /連不上/);
});
