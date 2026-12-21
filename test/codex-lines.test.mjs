import { test } from "node:test";
import assert from "node:assert/strict";
import { lineSplitter } from "../src/codex/adapter.mjs";

test("逐行切：跨區塊的行接得起來、一塊多行都切開", () => {
  const out = []; const feed = lineSplitter((l) => out.push(l));
  feed('{"a":1}\n{"b"'); feed(':2}\n'); feed("x"); feed("y\nz\n");
  assert.deepEqual(out, ['{"a":1}', '{"b":2}', "xy", "z"]);
});

test("逐行切：幾 MB 的一行分成很多小塊送來，不會變平方時間", () => {
  let got = 0; const feed = lineSplitter((l) => { got = l.length; });
  const chunk = "x".repeat(64 * 1024), n = 160; // 約 10 MB
  const t = performance.now();
  for (let i = 0; i < n; i++) feed(chunk);
  feed("\n");
  assert.equal(got, chunk.length * n);
  assert.ok(performance.now() - t < 1500, `花了 ${Math.round(performance.now() - t)} ms`);
});
