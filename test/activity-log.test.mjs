import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createActivityLog, parseSince } from "../src/app/activity-log.mjs";
import { classifyScreen } from "../src/app/screen-classify.mjs";

const mk = () => createActivityLog({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "act-")) });

test("狀態變化：忙碌→空閒附上這一回合秒數；同狀態不重複記；可查詢與彙總", () => {
  const a = mk(); const t0 = Date.parse("2026-12-09T10:00:00Z");
  a.observe([{ id: "claude:x", state: "idle" }], t0);
  a.observe([{ id: "claude:x", state: "busy" }], t0 + 20000);
  a.observe([{ id: "claude:x", state: "busy" }], t0 + 40000);
  a.observe([{ id: "claude:x", state: "idle" }], t0 + 140000);
  const ev = a.query({ conv: "claude:x", since: "2026-12-09T00:00:00Z", type: "state" });
  assert.deepEqual(ev.map((e) => e.to), ["idle", "busy", "idle"]);
  assert.equal(ev[2].busySec, 120);
  assert.equal(a.stateAt("claude:x", t0 + 60000).state, "busy");
  assert.equal(a.stateAt("claude:x", t0 + 60000).sec, 40);
  assert.equal(a.summary({ since: "2026-12-09T00:00:00Z" }).perConversation["claude:x"].busySec, 120);
});

test("訊息：建立與送達各記一次，送達時附對方當時狀態；已記過的結案不重複", () => {
  const a = mk(); const t0 = Date.now() - 60000;
  a.observe([{ id: "claude:b", state: "busy" }], t0);
  const row = { id: 7, created_at: new Date(t0 + 10000).toISOString(), source: "claude:a", target: "claude:b", origin: "agent", status: "queued", text: "❓問" };
  a.initCursor(6);
  a.observeMessages([row]);
  a.observeMessages([{ ...row, status: "delivered", delivered_at: new Date(t0 + 30000).toISOString() }]);
  a.observeMessages([{ ...row, status: "delivered", delivered_at: new Date(t0 + 30000).toISOString() }]);
  const ev = a.query({ type: "message", since: "1h" });
  assert.deepEqual(ev.map((e) => e.phase), ["created", "delivered"]);
  assert.equal(ev[1].targetState, "busy"); assert.equal(ev[1].latencySec, 20); assert.equal(ev[1].ask, true);
});

test("parseSince：相對時間與 ISO", () => {
  assert.equal(parseSince("10m", 1_000_000), 1_000_000 - 600000);
  assert.equal(parseSince("2026-12-09T00:00:00Z"), Date.parse("2026-12-09T00:00:00Z"));
});

test("畫面分類：授權視窗、選單、工作中、草稿、空輸入框", () => {
  assert.equal(classifyScreen({ lines: ["Do you want to proceed?", "❯ 1. Yes", "  2. No", "Esc to cancel"] }).kind, "permission");
  assert.equal(classifyScreen({ lines: ["Pick one", "❯ 1. 新對話", "  2. 繼續"] }).kind, "menu");
  assert.equal(classifyScreen({ lines: ["✻ Thinking… (12s · esc to interrupt)"], box: "" }).actionable, false);
  assert.equal(classifyScreen({ lines: ["x"], box: "沒送出的字" }).kind, "draft-in-input");
  assert.equal(classifyScreen({ lines: ["x"], box: "" }).kind, "idle-prompt");
  assert.equal(classifyScreen({ lines: ["x"], box: null }).kind, "unknown-screen");
});
