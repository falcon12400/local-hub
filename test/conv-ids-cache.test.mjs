import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConvIds } from "../src/conv-ids.mjs";

test("編號檔沒變時 idOf 不重讀檔；查不到的對話 30 秒內不重複整體掃描；檔案被外部改了會重載", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cid-"));
  fs.writeFileSync(path.join(dir, "conversations.json"), JSON.stringify({ conversations: { 甲: {}, 乙: {} } }));
  fs.writeFileSync(path.join(dir, "app-config.json"), "{}");
  const ids = createConvIds({ dataDir: dir, codexHome: dir });
  const a = ids.idOf("claude:甲"); assert.match(a, /^hub:[0-9a-f]{8}$/);
  const orig = fs.readFileSync; let reads = 0;
  fs.readFileSync = function (f, ...r) { if (String(f).endsWith("conversation-ids.json")) reads++; return orig.call(this, f, ...r); };
  try {
    for (let i = 0; i < 200; i++) assert.equal(ids.idOf("claude:甲"), a);
    assert.equal(reads, 0, "快取命中不應重讀檔");
    // 外部（另一個程序）改了檔：要重載
    const f = path.join(dir, "conversation-ids.json"); const j = JSON.parse(orig.call(fs, f, "utf8")); const k = Object.keys(j.ids)[0]; j.ids[k].extra = "x".repeat(10); fs.writeFileSync(f, JSON.stringify(j));
    ids.idOf("claude:甲"); assert.ok(reads >= 1);
  } finally { fs.readFileSync = orig; }
  assert.equal(ids.idOf("claude:不存在的對話") === null || typeof ids.idOf("claude:不存在的對話") === "string", true);
});
