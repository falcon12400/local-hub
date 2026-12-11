import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createTimeline } from "../src/app/timeline.mjs";

test("Codex rollout task lifecycle is indexed as working, interrupted, then completed", async () => {
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "test-codex-turn-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rollout.jsonl");
  const nl = String.fromCharCode(10);
  const append = (items) => fs.appendFileSync(file, items.map(JSON.stringify).join(nl) + nl);
  const event = (type, turn, timestamp) => ({ type: "event_msg", timestamp, payload: { type, turn_id: turn } });
  const reply = (id, text, timestamp) => ({ type: "response_item", timestamp, payload: { type: "message", id, role: "assistant", content: [{ type: "output_text", text }] } });
  const timeline = createTimeline({ db: new DatabaseSync(":memory:"), convSessions: () => [{ key: "s", file, provider: "codex" }] });

  append([event("task_started", "turn-1", "2026-11-29T00:00:00Z")]);
  await timeline.refresh("codex:test");
  assert.deepEqual({ ...timeline.codexTurnState("codex:test") }, { turn_id: "turn-1", state: "working", at: "2026-11-29T00:00:00Z", error: null });

  append([reply("answer-1", "partial", "2026-11-29T00:00:01Z"), event("turn_aborted", "turn-1", "2026-11-29T00:00:02Z")]);
  await timeline.refresh("codex:test");
  assert.equal(timeline.codexTurnState("codex:test")?.state, "interrupted");

  append([event("task_started", "turn-2", "2026-11-29T00:01:00Z"), reply("answer-2", "done", "2026-11-29T00:01:01Z"), event("task_complete", "turn-2", "2026-11-29T00:01:02Z")]);
  await timeline.refresh("codex:test");
  assert.deepEqual({ ...timeline.codexTurnState("codex:test") }, { turn_id: "turn-2", state: "completed", at: "2026-11-29T00:01:02Z", error: null });
  assert.equal(timeline.lastFinal("codex:test")?.text, "done");
});
