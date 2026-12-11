import test from "node:test";
import assert from "node:assert/strict";

await import("../web/markdown-table.js");
const { parseTableAt, allTables } = globalThis.LocalHubMarkdown;

test("Markdown table parser recognizes headers, inline code pipes, and uneven rows", () => {
  const lines = ["| 名稱 | 說明 |", "| --- | :---: |", "| **粗體** | `a|b` |", "| 少一格 |", "| 多一格 | 內容 | 忽略 |"];
  const parsed = parseTableAt(lines, 0);
  assert.deepEqual(parsed.table.headers, ["名稱", "說明"]);
  assert.deepEqual(parsed.table.rows, [["**粗體**", "`a|b`"], ["少一格", ""], ["多一格", "內容"]]);
  assert.equal(parsed.nextIndex, 5);
});

test("Markdown table parser rejects incomplete tables and ignores fenced code", () => {
  assert.equal(parseTableAt(["| 名稱 | 說明 |", "普通文字"], 0), null);
  assert.equal(parseTableAt(["a | b", "-- | --"], 0), null);
  assert.deepEqual(allTables("```\n| a | b |\n| --- | --- |\n| code | only |\n```\n\nno | table"), []);
});
