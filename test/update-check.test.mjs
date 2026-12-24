import test from "node:test";
import assert from "node:assert/strict";
import { createUpdateCheck, newestTag } from "../src/app/update-check.mjs";

const remote = "a\trefs/tags/v0.6.9\nb\trefs/tags/v0.6.11\nc\trefs/tags/v0.6.11^{}\nd\trefs/tags/app-v0.9.0\n";

test("取版號最大的正式版 tag", () => assert.equal(newestTag(remote), "v0.6.11"));

test("GitHub 有新版才標示，而且期限內不重查", async () => {
  let calls = 0, t = 0;
  const get = createUpdateCheck({ home: "x", isGithub: () => true, runningRef: () => "HEAD", now: () => t,
    git: async (a) => { calls++; return a.includes("describe") ? "v0.6.9" : remote; } });
  await get().settled;
  assert.deepEqual([get().available, get().latest, calls], [true, "v0.6.11", 2]);
  t = 7 * 3600_000;
  await get().settled;
  assert.equal(calls, 4);
});

test("查不到時不標示", async () => {
  const get = createUpdateCheck({ home: "x", isGithub: () => true, git: async () => { throw new Error("offline"); } });
  await get().settled;
  assert.equal(get().available, false);
});
