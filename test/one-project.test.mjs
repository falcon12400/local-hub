import test from "node:test";
import assert from "node:assert/strict";
import { parseProjects, findMultiBound } from "../scripts/import-projects.mjs";

const doc = (rowB) => `## 組\n\n| 專案 | Claude 對話 | Codex 對話 | 資料夾 | 檔案 | 說明 |\n|---|---|---|---|---|---|\n| 甲 | 對話甲 | — | — | — | x |\n| 乙 | ${rowB} | — | — | — | y |\n`;

test("一個對話只綁一個專案：同一個對話出現在兩個專案會被抓出來", () => {
  const bad = findMultiBound(parseProjects(doc("對話甲")));
  assert.deepEqual(bad, [{ conversation: "claude:對話甲", projects: ["甲", "乙"] }]);
});
test("寫成「—（說明）」或不同對話就沒有違規", () => {
  assert.deepEqual(findMultiBound(parseProjects(doc("—（對話甲屬專案甲，跨專案用傳訊）"))), []);
  assert.deepEqual(findMultiBound(parseProjects(doc("對話乙"))), []);
});
