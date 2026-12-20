import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversations } from "../src/lifecycle/conversations.mjs";

test("claude 執行檔換到一半（spawn 同步丟錯）：查對話清單要結束，不能永遠等", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-spawn-"));
  let calls = 0;
  const c = createConversations({ dataDir: dir, logsDir: dir, configPath: path.join(dir, "none.json"), enqueuePlatformMessage() {},
    findClaudeExe: async () => "claude.exe",
    spawnClaude: () => { calls++; throw new Error("spawn UNKNOWN"); } });
  let timer;
  const r = await Promise.race([c.list().then(() => "settled", () => "settled"), new Promise((res) => { timer = setTimeout(() => res("hang"), 5000); })]);
  clearTimeout(timer);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(calls > 0);
  assert.equal(r, "settled");
});
