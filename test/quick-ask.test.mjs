import test from "node:test";
import assert from "node:assert/strict";
import { quickAsk } from "../src/app/quick-ask.mjs";

test("快問：三種題型，必附沒回時的做法", () => {
  assert.equal(quickAsk({ type: "single", question: "用哪個？", options: ["甲", "乙"], default: "甲" }).ask.reply, "回覆快問「用哪個？」：");
  assert.equal(quickAsk({ type: "multi", question: "要哪些？", options: ["甲", "乙"], default: "全部" }).ask.options.length, 2);
  assert.deepEqual(quickAsk({ type: "text", question: "名稱？", options: ["忽略"], default: "沿用" }).ask.options, []);
  assert.ok(quickAsk({ type: "single", question: "用哪個？", options: ["甲", "乙"] }).error);
  assert.ok(quickAsk({ type: "single", question: "用哪個？", options: ["甲"], default: "甲" }).error);
  assert.ok(quickAsk({ type: "other", question: "x", default: "y" }).error);
});
