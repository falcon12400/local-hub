import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createTimeline } from "../src/app/timeline.mjs";

test("傳過的檔案：記下後直接查得到，不分大小寫，別的對話查不到", () => {
  const tl = createTimeline({ db: new DatabaseSync(":memory:") });
  tl.markSent("claude:甲", "C:/tmp/A.png");
  assert.equal(tl.wasSent("claude:甲", "c:/tmp/a.png"), true);
  assert.equal(tl.wasSent("claude:乙", "C:/tmp/A.png"), false);
});
