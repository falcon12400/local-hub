// 平台代按確認的安全條件（2026-12-14 使用者 #3014）：只有授權視窗且游標在「1. Yes」才可按
import { test } from "node:test";
import assert from "node:assert/strict";
import { canConfirmScreen } from "../src/app/screen-classify.mjs";
const yes = ["Bash command", "  git status", "Do you want to proceed?", "❯ 1. Yes", "  2. Yes, and don't ask again for git commands", "  3. No", "Esc to cancel"];
test("授權視窗、游標在 1. Yes → 可按", () => assert.equal(canConfirmScreen(yes), true));
test("游標在 2 或 3 → 不按", () => {
  assert.equal(canConfirmScreen(yes.map((l) => l.replace("❯ 1.", "  1.").replace("  3. No", "❯ 3. No"))), false);
  assert.equal(canConfirmScreen(yes.map((l) => l.replace("❯ 1.", "  1.").replace("  2. Yes", "❯ 2. Yes"))), false);
});
test("1. 選項本身是「不再詢問」→ 不按", () => assert.equal(canConfirmScreen(["Do you want to proceed?", "❯ 1. Yes, and don't ask again", "  2. No", "Esc to cancel"]), false));
test("不是授權視窗（一般選單、空畫面、輸入框）→ 不按", () => {
  assert.equal(canConfirmScreen(["Pick a model", "❯ 1. Sonnet", "  2. Opus"]), false);
  assert.equal(canConfirmScreen([]), false);
  assert.equal(canConfirmScreen(["❯ ", "auto mode on"]), false);
});

import { dialogOptions } from "../src/app/screen-classify.mjs";
test("選項清單：完整取出編號、文字與目前游標；非授權視窗或編號不連續回空", () => {
  assert.deepEqual(dialogOptions(yes), [{ n: 1, text: "Yes", selected: true }, { n: 2, text: "Yes, and don't ask again for git commands", selected: false }, { n: 3, text: "No", selected: false }]);
  assert.deepEqual(dialogOptions(["Pick a model", "❯ 1. Sonnet", "  2. Opus"]), []);
  assert.deepEqual(dialogOptions(["Do you want to proceed?", "❯ 1. Yes", "  3. No", "Esc to cancel"]), []);
  assert.deepEqual(dialogOptions([]), []);
});
