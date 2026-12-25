import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const fn = /function prunePending[\s\S]*?\n}\n/.exec(src)[0];
const make = (S) => new Function("S", "DELIVERED_GHOST_TTL_MS", `${fn}; return prunePending;`)(S, 900000);

test("對帳晚補到 messageId 時，畫面上已有正式訊息的暫時泡泡要拿掉", () => {
  const S = { pending: [{ messageId: 7, state: "sending" }, { messageId: 8, state: "queued" }, { messageId: null, state: "local" }], msgs: new Map([["c", { items: [{ relayMessageId: 7 }] }]]) };
  assert.equal(make(S)(), true);
  assert.deepEqual(S.pending.map((p) => p.messageId), [8, null]);
});
