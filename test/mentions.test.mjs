import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractPaths, kindOf, createMentions } from "../src/app/mentions.mjs";

const B = String.fromCharCode(92); // 反斜線
const win = (...parts) => parts.join(B);

test("從文字抓路徑：反斜線、正斜線、file:///（中文檔名、去掉結尾標點、遇到全形標點停）", () => {
  assert.deepEqual(extractPaths(`圖在 ${win("D:", "Document", "範例", "圖1.png")}，請看`), [win("D:", "Document", "範例", "圖1.png")]);
  assert.deepEqual(extractPaths("`e:/a/b c.txt` and (" + win("C:", "x", "y.md") + ")."), [win("e:", "a", "b c.txt"), win("e:", "a", "b"), win("C:", "x", "y.md")]);
  // 有空白的路徑：Markdown 角括號連結（使用者 #313）
  assert.deepEqual(extractPaths("[圖](</" + win("D:", "課表 教案", "a.jpg") + ">)"), [win("D:", "課表 教案", "a.jpg")]);
  assert.deepEqual(extractPaths("file:///d:/Doc/%E5%9C%96.jpg"), [win("d:", "Doc", "圖.jpg")]);
  assert.equal(kindOf("a.JPG"), "image"); assert.equal(kindOf("a.md"), "doc"); assert.equal(kindOf("a.mjs"), "code"); assert.equal(kindOf("a.zip"), "other");
});

test("提到的檔案：合併文字提到與工具呼叫（送出／建立／讀取），只留存在的檔案，擋機密與雜訊，新的在前", async () => {
  // 暫存放在 data（.gitignore 了）；系統 Temp 資料夾會被當成雜訊過濾掉
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "test-mentions-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = (...n) => { const p = path.join(dir, ...n); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); return p; };
  const sent = f("out.png"), written = f("note.md"), read = f("ref.jpg"), said = f("said.txt"), secret = f("oauth_creds.json"), noise = f("desktop-gateway", "data", "captures", "s.png");
  const gone = path.join(dir, "gone.png");
  const transcript = path.join(dir, "t.jsonl");
  const tool = (name, input, at) => JSON.stringify({ type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", name, input }] } });
  fs.writeFileSync(transcript, [
    tool("Read", { file_path: read }, "2026-11-23T01:00:00Z"),
    tool("Write", { file_path: written, content: "" }, "2026-11-23T02:00:00Z"),
    tool("SendUserFile", { files: [sent, gone] }, "2026-11-23T03:00:00Z"),
    tool("Read", { file_path: noise }, "2026-11-23T03:30:00Z"),
  ].join("\n"));
  const timeline = { refresh: async () => {}, texts: () => [{ at: "2026-11-23T00:30:00Z", role: "assistant", text: `看 ${said} 和 ${secret} 還有 ${sent}` }] };
  const m = createMentions({ timeline, claudeFiles: () => [transcript] });
  const proj = { id: "p", conversations: ["claude:x"] };
  const list = await m.list(proj);
  assert.deepEqual(list.map((x) => [x.name, x.how]), [["out.png", "sent"], ["note.md", "written"], ["ref.jpg", "read"], ["said.txt", "mentioned"]]);
  assert.equal(list[0].mentions, 2); assert.equal(list[0].firstMentionedAt, "2026-11-23T00:30:00Z");
  assert.equal(await m.allowed(proj, sent), true);
  assert.equal(await m.allowed(proj, secret), false);
});
