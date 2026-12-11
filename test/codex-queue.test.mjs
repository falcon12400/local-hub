// Codex 佇列查詢（2026-11-24 #218）：用 [local-hub #N] 比對 queue_1.sqlite 的 queued_items（唯讀）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codexQueueHas } from "../src/codex/adapter.mjs";

test("codexQueueHas：佇列裡有回 true、沒有回 false、讀不到資料庫回 null", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  const db = new DatabaseSync(path.join(home, "queue_1.sqlite"));
  db.exec("CREATE TABLE queued_items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, queue_order INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)");
  db.prepare("INSERT INTO queued_items VALUES (?,?,?,?,?,?)").run("q1", "t1", JSON.stringify({ UserInput: { content: [{ type: "text", text: "[local-hub #12]【使用者本人經手機傳送】\n嗨" }] } }), 1, 0, 0);
  db.close();
  assert.equal(codexQueueHas("t1", "[local-hub #12]", home), true);
  assert.equal(codexQueueHas("t1", "[local-hub #13]", home), false);
  assert.equal(codexQueueHas("t2", "[local-hub #12]", home), false);
  assert.equal(codexQueueHas("t1", "[local-hub #12]", path.join(home, "nope")), null);
});
