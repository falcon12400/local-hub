import test from "node:test";
import assert from "node:assert/strict";
import { classifyScreen } from "../src/app/screen-classify.mjs";

test("回覆裡的編號清單不是選單", () => {
  const lines = ["  讓它穩定的做法：", "  1. 網址：可以點開", "  2. 圖片：直接預覽", "───── 對話 ─", "❯ 好，兩項都做"];
  assert.notEqual(classifyScreen({ lines, box: "" }).kind, "menu");
});

test("游標停在編號上才是選單", () => {
  assert.equal(classifyScreen({ lines: ["選一個模型", "❯ 1. Sonnet", "  2. Opus"] }).kind, "menu");
});
