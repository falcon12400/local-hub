import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { REPLY_CODES, executionFromReply } from "../src/app/reply-codes.mjs";
import { createNotifications } from "../src/app/notifications.mjs";

const status = REPLY_CODES.find((code) => code.id === "status");
const inProgress = status.values[0];
const inProgressLine = [...status.rule.matchAll(/`([^`]+)`/g)].map((match) => match[1]).find((line) => line.includes(inProgress));

test("unverified in-progress reply is not a working execution state", () => {
  const reply = { text: `Work is planned.\n${inProgressLine}`, at: "2026-11-29T00:00:00.000Z", seq: 7 };
  assert.equal(executionFromReply(reply, { inProgressVerified: false }).state, "unknown");
  assert.equal(executionFromReply(reply, { inProgressVerified: false }).evidence, "reply-in-progress-unverified");
  assert.equal(executionFromReply(reply).state, "working", "legacy callers retain their explicit default until migrated");
});

test("unverified in-progress reply produces a rate-limited correction reminder", async () => {
  let t = Date.parse("2026-11-29T00:00:00Z");
  const items = [];
  const reminders = [];
  const notifications = createNotifications({
    db: new DatabaseSync(":memory:"),
    now: () => t,
    lastUserAt: () => "2026-11-28T23:59:00Z",
    isWorkActive: () => false,
  });
  const scan = () => notifications.scanReplies({
    ids: ["agy:test"],
    page: (_id, options) => ({ items: items.filter((item) => item.seq > (options.after ?? 0)), hasMore: false }),
    lastSeq: () => items.length,
    remind: async (id, text) => reminders.push({ id, text }),
  });
  await scan();
  items.push({ seq: 1, role: "assistant", kind: "text", final: true, text: `Work is planned.\n${inProgressLine}`, at: new Date(t).toISOString() });
  await scan();
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].id, "agy:test");
  assert.match(reminders[0].text, /job run/);
  t += 60_000;
  items.push({ seq: 2, role: "assistant", kind: "text", final: true, text: `Still planned.\n${inProgressLine}`, at: new Date(t).toISOString() });
  await scan();
  assert.equal(reminders.length, 1, "the reminder is rate-limited");
});
