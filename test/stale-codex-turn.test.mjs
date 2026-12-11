import test from "node:test";
import assert from "node:assert/strict";
import { staleCodexTurnState } from "../src/app/app-api.mjs";

test("unfinished Codex rollout turns become interrupted only after the inactivity grace period", () => {
  const turn = { turn_id: "turn-1", state: "working", at: "2026-11-29T00:00:00.000Z" };
  assert.equal(staleCodexTurnState(turn, "2026-11-29T00:09:59.999Z", Date.parse("2026-11-29T00:10:00.000Z")), null);
  assert.deepEqual(staleCodexTurnState(turn, "2026-11-29T00:00:00.000Z", Date.parse("2026-11-29T00:10:00.001Z")), {
    state: "interrupted", evidence: "rollout-task-stale", turnId: "turn-1", at: "2026-11-29T00:00:00.000Z",
    lastActivityAt: "2026-11-29T00:00:00.000Z", staleAfterSeconds: 600,
  });
  assert.equal(staleCodexTurnState({ ...turn, state: "completed" }, "2026-11-29T00:00:00.000Z", Date.now()), null);
});
