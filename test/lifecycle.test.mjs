// 生命週期模組的純函式測試（模擬資料，不碰任何真的對話或程序）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-lc-"));
process.env.CLAUDE_CONFIG_DIR = tmp;
const { treeOf } = await import("../src/lifecycle/proc.mjs");
const { summarize, repliesSince, transcriptHas } = await import("../src/lifecycle/transcript.mjs");

test("treeOf：包含對話本體與子孫程序，不含父程序（pty-host）與 conhost", () => {
  const table = [
    { pid: 10, ppid: 1, name: "claude.exe", ws: 120 },   // pty-host
    { pid: 11, ppid: 10, name: "claude.exe", ws: 300 },  // 對話本體
    { pid: 12, ppid: 10, name: "conhost.exe", ws: 7 },
    { pid: 13, ppid: 11, name: "node.exe", ws: 40 },     // MCP
    { pid: 14, ppid: 13, name: "powershell.exe", ws: 90 },
    { pid: 15, ppid: 11, name: "conhost.exe", ws: 5 },
  ];
  assert.deepEqual(treeOf(11, table).map((r) => r.pid).sort(), [11, 13, 14]);
});

function writeTranscript(sid, entries) {
  const dir = path.join(tmp, "projects", "X");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}
const SID = "00000000-0000-4000-8000-0000000000aa";
const u = (t, text) => ({ type: "user", timestamp: t, message: { role: "user", content: text } });
const a = (t, content, usage) => ({ type: "assistant", timestamp: t, message: { role: "assistant", content, usage } });

test("summarize：最後活動、上下文大小、回合結束；排除子代理", () => {
  writeTranscript(SID, [
    u("2026-11-19T10:00:00Z", "[local-hub #5]【平台例行訊息】請更新"),
    a("2026-11-19T10:00:02Z", [{ type: "tool_use", id: "t1", name: "Read", input: {} }], { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 5 }),
    { ...a("2026-11-19T10:00:03Z", [{ type: "text", text: "子代理" }]), isSidechain: true },
    u("2026-11-19T10:00:04Z", [{ type: "tool_result", tool_use_id: "t1", content: "..." }]),
    a("2026-11-19T10:00:06Z", [{ type: "text", text: "已更新" }], { input_tokens: 20, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 8 }),
  ]);
  const s = summarize(SID);
  assert.equal(s.lastActivityAt, "2026-11-19T10:00:06Z");
  assert.equal(s.contextTokens, 2028);
  assert.equal(s.turnEnded, true);
  const r = repliesSince(SID, "2026-11-19T09:59:00Z");
  assert.deepEqual(r.map((x) => [x.text, x.final]), [["已更新", true]]);
  assert.equal(transcriptHas(SID, "[local-hub #5]"), true);
  assert.equal(transcriptHas(SID, "[local-hub #6]"), false);
});

test("summarize：最後一筆是工具呼叫時，回合未結束", () => {
  writeTranscript(SID, [u("2026-11-19T11:00:00Z", "做事"), a("2026-11-19T11:00:01Z", [{ type: "tool_use", id: "t2", name: "Bash", input: {} }], { input_tokens: 1, output_tokens: 1 })]);
  assert.equal(summarize(SID).turnEnded, false);
});
