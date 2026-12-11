// 逐字稿頁面：串起新舊 session、去掉工具結果與系統附加內容、工具呼叫收合、跳脫 HTML
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-history-"));
process.env.CLAUDE_CONFIG_DIR = dir;
fs.mkdirSync(path.join(dir, "projects", "p"), { recursive: true });
const line = (o) => JSON.stringify(o);
fs.writeFileSync(path.join(dir, "projects", "p", "old-1111.jsonl"), [
  line({ type: "user", timestamp: "2026-11-01T01:00:00Z", message: { content: "舊的問題 <b>粗</b><system-reminder>隱藏</system-reminder>" } }),
  line({ type: "assistant", timestamp: "2026-11-01T01:00:05Z", message: { content: [{ type: "text", text: "先查一下" }, { type: "tool_use", name: "Bash", input: { description: "列出檔案" } }] } }),
  line({ type: "user", timestamp: "2026-11-01T01:00:06Z", message: { content: [{ type: "tool_result", content: "很長的輸出" }] } }),
  line({ type: "assistant", timestamp: "2026-11-01T01:00:09Z", message: { content: [{ type: "text", text: "舊的回答" }] } }),
  line({ type: "assistant", isSidechain: true, timestamp: "2026-11-01T01:00:10Z", message: { content: [{ type: "text", text: "子代理" }] } }),
].join("\n"));
fs.writeFileSync(path.join(dir, "projects", "p", "new-2222.jsonl"), line({ type: "user", timestamp: "2026-11-02T01:00:00Z", message: { content: "<command-name>/clear</command-name><command-args></command-args>" } }));

const { createHistory } = await import("../src/history.mjs");
const h = createHistory({ convState: () => ({ 測試: { name: "測試", sessionId: "new-2222", sessionHistory: ["old-1111"] } }) });
async function get(p) {
  let out = null;
  await h.handle({ method: "GET" }, {}, new URL(p, "http://x"), { send: (_res, code, body) => (out = { code, body }) });
  return out;
}

test("各段清單：新舊 session 都列出，新的在上", async () => {
  const r = await get("/history/" + encodeURIComponent("測試"));
  assert.equal(r.code, 200);
  assert.ok(r.body.indexOf("new-2222") < r.body.indexOf("old-1111"));
});
test("逐字稿：文字保留、工具結果與子代理不顯示、系統附加內容去掉、HTML 跳脫", async () => {
  const r = await get("/history/" + encodeURIComponent("測試") + "/old-1111");
  assert.equal(r.code, 200);
  assert.match(r.body, /舊的問題 &lt;b&gt;粗&lt;\/b&gt;/);
  assert.match(r.body, /先查一下\n\n舊的回答/); // 連續的助理片段合併
  assert.match(r.body, /工具 1 次.*Bash：列出檔案/s);
  assert.doesNotMatch(r.body, /很長的輸出|子代理|隱藏/);
  assert.match(r.body, /下一段對話/);
});
test("本機指令簡化、不屬於該對話的 session 回 404", async () => {
  assert.match((await get("/history/" + encodeURIComponent("測試") + "/new-2222")).body, /\/clear/);
  assert.equal((await get("/history/" + encodeURIComponent("測試") + "/zzzz")).code, 404);
  assert.equal((await get("/history/不存在")).code, 404);
});
