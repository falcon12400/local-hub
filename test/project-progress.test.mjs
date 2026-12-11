import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProjectProgress } from "../src/app/project-progress.mjs";

test("project progress only exposes a bounded JSONL summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-progress-"));
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ projects: [{ id: "smartfun", name: "範例網站" }] }));
  const source = path.join(dir, "live.jsonl");
  fs.writeFileSync(source, [
    { ts: "2026-12-02T06:00:00Z", tool: "GEMINI", stage: "submit", message: "共 3 項，開始處理", meta: { itemId: "p1" } },
    { ts: "2026-12-02T06:00:10Z", tool: "GEMINI", stage: "done", message: "p1 完成", meta: { itemId: "p1", status: "completed" } },
    { ts: "2026-12-02T06:00:20Z", tool: "GEMINI", stage: "poll", message: "p2 狀態=running", meta: { itemId: "p2", jobId: "job-2", status: "running", elapsed: 84 } },
  ].map(JSON.stringify).join("\n") + "\n");
  const progress = createProjectProgress({ dataDir: dir });
  const attached = progress.attach({ project: "範例網站", sourceFile: source, title: "Gemini 批次生圖" });
  assert.equal(attached.attached, true);
  const [item] = progress.list("smartfun");
  assert.equal(item.title, "Gemini 批次生圖");
  assert.equal(item.state, "running");
  assert.equal(item.totalItems, 3);
  assert.equal(item.completedItems, 1);
  assert.equal(item.activeItems, 1);
  assert.equal(item.current.itemId, "p2");
  assert.equal(JSON.stringify(item).includes(source), false);
  assert.equal(progress.detach(item.id).detached, true);
  assert.equal(progress.list("smartfun").length, 0);
});
