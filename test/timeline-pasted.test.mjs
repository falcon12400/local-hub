import test from "node:test";
import assert from "node:assert/strict";
import { parseHead } from "../src/app/timeline.mjs";

test("Claude Code 包成 pasted_content 的平台訊息：拆掉外殼後認得出來源與編號（#4622）", () => {
  const t = '<pasted_content id="dcc2">\n[local-hub #4567]【使用者本人經手機傳送】 以下整理成可以直接複製\n</pasted_content id="dcc2">';
  const h = parseHead(t);
  assert.equal(h.role, "user"); assert.equal(h.relayId, 4567); assert.equal(h.text, "以下整理成可以直接複製");
  const a = parseHead('<pasted_content id="x1">\n[local-hub #12]【程式代轉的通知｜來源：local-hub／claude:甲】 ❓ 問題\n</pasted_content id="x1">');
  assert.equal(a.role, "agent"); assert.equal(a.relayId, 12);
  assert.equal(parseHead("一般文字").text, "一般文字");
});
