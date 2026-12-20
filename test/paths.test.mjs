import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { homePaths, codeRoot } from "../src/paths.mjs";

test("平台家目錄：預設是程式資料夾；HUB_HOME 可把資料移出程式資料夾；HUB_DATA／HUB_LOGS 優先", () => {
  const keep = { HUB_HOME: process.env.HUB_HOME, HUB_DATA: process.env.HUB_DATA, HUB_LOGS: process.env.HUB_LOGS };
  try {
    delete process.env.HUB_HOME; delete process.env.HUB_DATA; delete process.env.HUB_LOGS;
    assert.equal(homePaths().data, path.join(codeRoot, "data"));
    const home = path.join(os.tmpdir(), "hub-home-x");
    process.env.HUB_HOME = home;
    assert.deepEqual(homePaths(), { home, data: path.join(home, "data"), logs: path.join(home, "logs") });
    process.env.HUB_DATA = path.join(home, "d2");
    assert.equal(homePaths().data, path.join(home, "d2"));
    // 測試傳別的資料夾時不受環境變數影響
    const other = path.join(os.tmpdir(), "other-root");
    assert.equal(homePaths(other).data, path.join(other, "data"));
  } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
