// 送訊與輸入框（2026-12-08 使用者 #1756）：認輸入框、卡住時只補 Enter、黏在一起的訊息拆開。不碰真的對話。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readInputBox, boxHolds } from "../src/relay/input-box.mjs";
import { createRelay } from "../src/relay/relay.mjs";
import { parseHead, splitMerged } from "../src/app/timeline.mjs";

const screen = (box, top = "────────────── 測試 ─") => `\x1b[1;1H\x1b[2J ● OK\r\n${top}\r\n${box}\r\n\x1b[0;37;90m──────────────\x1b[0m\r\n  auto mode on\x1b[0K`;

test("輸入框：空框、草稿、灰色提示字、沒有框", () => {
  assert.equal(readInputBox(screen("❯ ")), "");
  assert.equal(readInputBox(screen("❯ 打到一半")), "打到一半");
  assert.equal(readInputBox(screen('❯ \x1b[0;37;90mTry "fix tests"\x1b[0m')), "");
  // 建議句：顏色丟失時靠游標位置分辨（游標在句首＝沒有打字；在句尾＝草稿）
  assert.equal(readInputBox(screen("❯ 下載相簿，幫我做玩法") + "\r\x1b[2A\x1b[3G"), "");
  assert.equal(readInputBox(screen("❯ 打到一半") + "\r\x1b[2A\x1b[11G"), "打到一半");
  assert.equal(readInputBox("Switch model?\r\n❯ 1. Yes"), null);
});

test("輸入框比對：長訊息只露出後半段、emoji 顯示不出來也認得", () => {
  const line = "[local-hub #7]【使用者本人經手機傳送】 📢 " + "很長的內容".repeat(30) + "結尾在這裡";
  assert.ok(boxHolds(readInputBox(screen("  很長的內容很長的內容結尾在這裡", "─── ↑ 6 more ───")), line));
  assert.ok(boxHolds("[local-hub #7]【使用者本人經手機傳送】 � 很長的內容", "[local-hub #7]【使用者本人經手機傳送】 📢 很長的內容"));
  assert.equal(boxHolds("我自己打到一半的草稿內容", line), false);
});

const SID = "00000000-0000-4000-8000-000000000009";
async function run(attach, has) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-box-"));
  const calls = [];
  const relay = createRelay({ dataDir: dir, deps: {
    findExe: async () => "claude", list: async () => [{ sessionId: SID, pid: 1, kind: "background", id: "job1", status: "idle" }],
    has: () => has(calls), attach: async (exe, job, line, o) => { calls.push(o.guard); return { steps: [], ...attach(calls) }; }, confirmTries: 2, confirmMs: 10 } });
  const id = relay.enqueue({ target: `claude:${SID}`, source: "手機", text: "hi", origin: "user" });
  const end = Date.now() + 5000;
  while (Date.now() < end && (["queued", "sending"].includes(relay.get(id).status))) await new Promise((r) => setTimeout(r, 20));
  const m = relay.get(id); relay.stop();
  return { m, calls };
}

test("紀錄找不到但卡在輸入框：只補按 Enter 後算送達", async () => {
  const { m, calls } = await run((c) => (c.length === 2 ? { ok: true, nudged: true } : { ok: false }), (c) => c.length >= 2);
  assert.equal(m.status, "delivered"); assert.match(m.detail, /卡在輸入框/);
  assert.equal(calls.length, 2); assert.equal(calls[1].nudgeOnly, true);
});

test("紀錄和輸入框都沒有：失敗並寫明沒送到", async () => {
  const { m } = await run((c) => (c.length === 2 ? { ok: true, nudged: false, box: "empty" } : { ok: true }), () => false);
  assert.equal(m.status, "failed"); assert.match(m.detail, /^沒送到/);
});

test("輸入框有別人的草稿：不打字、稍後再送", async () => {
  const { m, calls } = await run(() => ({ ok: false, blocked: "draft" }), () => false);
  assert.equal(m.status, "waiting"); assert.match(m.detail, /未送出的文字/); assert.equal(calls.length, 1);
});

test("黏在一起的訊息拆開，重複的只留一則", () => {
  const user = "[local-hub #1710]【使用者本人經手機傳送】 不是用腳本嗎？";
  const h = parseHead(`[local-hub #1708]【程式代轉的通知｜來源：local-hub／排程】 第一則${user}${user}`);
  const parts = splitMerged({ id: "c:u", role: h.role, text: h.text, source: h.source, relayId: h.relayId });
  assert.deepEqual(parts.map((p) => [p.relayId, p.role, p.text]), [[1708, "agent", "第一則"], [1710, "user", "不是用腳本嗎？"]]);
});

test("Mac 終端機的控制碼不算輸入框裡的字", () => {
  const line = "─".repeat(40);
  const raw = "\x1b[36;1H" + line + "\r\n❯ \r\n" + line + "\x1b[37;3H\x1b(B\x0f\x1b[>0q\x1b[>4;2m\x1bP+q544e\x1b\\";
  assert.equal(readInputBox(raw), "");
});

test("結尾是反斜線：打字時補空白，框裡少了反斜線仍認得出是平台的訊息", async () => {
  const { enterSafe } = await import("../src/relay/deliver.mjs");
  const { boxHolds } = await import("../src/relay/input-box.mjs");
  const line = "[local-hub #3417] 只寫入 /smartfunTest/activities/p17-07/videos = [" + "\\";
  assert.equal(enterSafe(line), line + " ");
  assert.equal(enterSafe("一般訊息"), "一般訊息");
  assert.ok(boxHolds(line.slice(0, -1) + "\n", line));
  assert.ok(!boxHolds("使用者自己打到一半的另一段文字", line));
});
