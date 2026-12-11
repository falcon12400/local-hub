import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDecisions } from "../src/app/decisions.mjs";

test("沒有專案也能登記待決策，並顯示給提問的對話", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-dec-"));
  try {
    const d = createDecisions({ dataDir: dir });
    const r = d.add({ project: "-", from: "管理員", question: "要不要升級？", background: "有新版", next: "升級", options: ["要", "不要"] });
    assert.equal(r.code, 201, r.error);
    assert.equal(r.item.from, "claude:管理員");
    assert.equal(d.pendingFor("claude:管理員").length, 1);
    assert.equal(d.pendingFor("claude:別人").length, 0);
    assert.equal(d.add({ project: "寫錯的專案", from: "管理員", question: "還是沒專案時也收" }).code, 201);
    // 有專案時，寫錯專案名稱仍然擋下
    fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ projects: [{ id: "p1", name: "網站", conversations: ["claude:A"] }] }));
    assert.equal(d.add({ project: "寫錯的專案", from: "管理員", question: "x" }).code, 404);
    assert.equal(d.add({ project: "-", from: "管理員", question: "不歸專案" }).code, 201);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
