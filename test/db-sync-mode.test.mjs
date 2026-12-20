import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";

// 舊電腦的 HDD 上，WAL 預設的 synchronous=FULL 每次提交都要等實體磁碟（實測單筆約 34 毫秒，NORMAL 約 0.03 毫秒），
// 平台主程序大量同步提交會造成事件迴圈停頓（2026-12-19 實測）。兩個主要資料庫必須用 NORMAL（WAL 下不會損毀，只可能在斷電時少最後幾筆）。
test("app.sqlite 與 relay.sqlite 開啟時設 synchronous = NORMAL", () => {
  for (const f of ["src/app/app-api.mjs", "src/relay/relay.mjs"]) assert.match(fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;/, f);
});
