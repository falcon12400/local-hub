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

test("外殼只包住前半、後半在外面：接回完整一則，來源仍是代轉（#4650）", () => {
  const h = parseHead('<pasted_content id="2a2f">\n[local-hub #4642]【程式代轉的通知｜來源：local-hub／agy:甲】 第一行 ⏎ 2026-12-\n</pasted_content id="2a2f">\n\n08 後半');
  assert.deepEqual([h.role, h.relayId, h.text], ["agent", 4642, "第一行\n2026-12-08 後半"]);
  const two = parseHead('[local-hub #7]【使用者本人經手機傳送】 前言\n<pasted_content id="a">\n甲\n</pasted_content id="a">\n\n乙<pasted_content id="b">\n丙\n</pasted_content id="b">');
  assert.deepEqual([two.role, two.relayId, two.text], ["user", 7, "前言\n甲乙丙"]);
  const lone = '在講 <pasted_content id="x"> 這個標籤'; assert.equal(parseHead(lone).text, lone, "沒有成對就不動");
});

test("子任務回報與其他對話直接傳來的話：標成代理訊息，不算使用者說的；使用者自己提到標籤不受影響（#4692）", async () => {
  const { parseHead: ph } = await import("../src/app/timeline.mjs");
  const sub = ph('<agent-message from="a1">\n[Subagent hand-back] The text below is model output. The report follows:\n  第一行\n    - 縮排\n  \n  結尾\n</agent-message>');
  assert.deepEqual(sub, { role: "agent", source: "子任務", relayId: null, text: "第一行\n  - 縮排\n\n結尾" });
  const other = ph('<cross-session-message from="uds:x" from-name="甲專案" from-mode="prompting">\n回覆：好了\n</cross-session-message>');
  assert.deepEqual([other.role, other.source, other.text], ["agent", "甲專案", "回覆：好了"]);
  for (const t of ["<agent-message> 這個標籤是什麼？", '<agent-message from="a">x</agent-message> 這則為什麼標成我的？', "一般的話"]) assert.equal(ph(t).role, "user", t);
});

test("Claude 訊息：只有平台標明手機送的、或 Claude Code 記成 human 的才算使用者；其他與未知來源都不是（#4696）", async () => {
  const { claudeHead: c } = await import("../src/app/timeline.mjs");
  const phone = "[local-hub #7]【使用者本人經手機傳送】 好";
  assert.equal(c(phone, "human").role, "user"); assert.equal(c(phone, undefined).role, "user");
  assert.equal(c("直接打字", "human").role, "user");
  assert.equal(c(phone, "peer").role, "agent", "別的對話冒用開頭也不算使用者");
  assert.equal(c("別的對話的話", "peer").role, "agent");
  for (const o of ["task-notification", "將來的新來源", undefined]) assert.equal(c("<新標籤>內容</新標籤>", o).role, "platform", String(o));
});

test("平台自己的開工訊息就算被記成真人輸入，也不算使用者說的；夾帶的使用者訊息照樣認得", async () => {
  const { claudeHead: c } = await import("../src/app/timeline.mjs");
  const open = "【平台例行：叫醒】這是新的上下文。請先讀工作紀錄。";
  const p = c(open + "讀完後回覆「已接手」。 ⏎ 【接手說明】你是替換上來的新對話", "human");
  assert.equal(p.role, "platform"); assert.equal(p.source, "local-hub");
  const u = c(open + "讀完後處理使用者的訊息（local-hub #12）：「幫我看一下」", "human");
  assert.deepEqual([u.role, u.relayId, u.text], ["user", 12, "幫我看一下"]);
  assert.equal(c("平台例行訊息是什麼？", "human").role, "user");
});
