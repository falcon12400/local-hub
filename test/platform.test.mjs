import { test } from "node:test";
import assert from "node:assert/strict";

test("個人資料夾位置讀 data/paths.json（環境變數優先；沒設就用預設）", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-paths-"));
  const save = { d: process.env.HUB_DATA, w: process.env.HUB_WORK_ROOT, s: process.env.HUB_SHARED_DIR, c: process.env.CODEX_HOME };
  try {
    delete process.env.HUB_WORK_ROOT; delete process.env.HUB_SHARED_DIR; delete process.env.CODEX_HOME;
    process.env.HUB_DATA = dir;
    const p = await import("../src/platform.mjs");
    assert.equal(p.workRoot(), path.join(os.homedir(), "local-hub-work"));
    fs.writeFileSync(path.join(dir, "paths.json"), JSON.stringify({ workRoot: "/x/work", sharedDir: "/x/shared", codexHome: "/x/codex" }));
    assert.equal(p.workRoot(), "/x/work");
    assert.equal(p.sharedDir(), "/x/shared");
    assert.equal(p.codexHomeDir(), "/x/codex");
    process.env.HUB_WORK_ROOT = "/env/work";
    assert.equal(p.workRoot(), "/env/work");
  } finally {
    for (const [k, v] of [["HUB_DATA", save.d], ["HUB_WORK_ROOT", save.w], ["HUB_SHARED_DIR", save.s], ["CODEX_HOME", save.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
