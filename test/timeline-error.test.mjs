// 回合帶錯誤結束（2026-11-25 #232：Codex 額度用完）→ 時間軸插「回合沒有完成」，送達狀態變失敗。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTimeline } from "../src/app/timeline.mjs";

test("Codex 回合因額度用完失敗：插入狀態、delivery 回 failed；之後成功回覆的不受影響", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-err-"));
  const f = path.join(dir, "rollout.jsonl");
  const L = (o) => JSON.stringify(o) + "\n";
  const msg = (id, n, text) => L({ timestamp: `2026-11-25T00:0${n}:00Z`, type: "response_item", payload: { type: "message", id, role: "user", content: [{ type: "input_text", text }] } });
  fs.writeFileSync(f,
    msg("m1", 1, "[local-hub #11]【使用者本人經手機傳送】\n第一則") +
    L({ timestamp: "2026-11-25T00:01:01Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: null, error: { message: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:20 AM." } } }) +
    msg("m2", 2, "[local-hub #12]【使用者本人經手機傳送】\n第二則") +
    L({ timestamp: "2026-11-25T00:02:05Z", type: "response_item", payload: { type: "message", id: "m3", role: "assistant", content: [{ type: "output_text", text: "好" }] } }) +
    L({ timestamp: "2026-11-25T00:02:06Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } }));
  const tl = createTimeline({ db: new DatabaseSync(":memory:"), convSessions: () => [{ key: "x", file: f, provider: "codex" }] });
  await tl.refresh("codex:x");
  const items = tl.page("codex:x", { limit: 50 }).items;
  const st = items.find((x) => x.kind === "status");
  assert.equal(st.text, "（回合沒有完成：額度用完（3:20 AM 後可再試））");
  const d1 = tl.delivery("codex:x", 11);
  assert.equal(d1.failed, true); assert.match(d1.error, /額度用完/);
  const d2 = tl.delivery("codex:x", 12);
  assert.ok(!d2.failed); assert.ok(d2.replySeq);
});
