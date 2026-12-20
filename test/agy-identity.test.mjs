import { test } from "node:test";
import assert from "node:assert/strict";
import { agyEnv } from "../src/agy/adapter.mjs";

test("agy 不繼承 Claude／Codex 的身分", () => {
  const env = agyEnv(null, { PATH: "x", CLAUDE_CODE_SESSION_ID: "c", CODEX_THREAD_ID: "t", LOCAL_HUB_AGY_ID: "別人" });
  assert.deepEqual(env, { PATH: "x", LOCAL_HUB_AGY_ID: "new" });
});
test("既有對話帶自己的編號", () => {
  const env = agyEnv("abcdef12-0000-4000-8000-000000000000", { CLAUDE_CODE_SESSION_ID: "c" });
  assert.ok(env.LOCAL_HUB_AGY_ID && env.LOCAL_HUB_AGY_ID !== "new");
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});
