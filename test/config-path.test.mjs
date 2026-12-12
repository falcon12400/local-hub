import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cfgPath } from "../src/config-path.mjs";
import { plan, apply, undo } from "../scripts/migrate-config.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-cfg-"));

test("設定檔位置：新位置優先；只有舊位置有就沿用；都沒有時看有沒有 config/ 資料夾", () => {
  const d = tmp();
  try {
    assert.equal(cfgPath(d, "app-config.json"), path.join(d, "app-config.json"), "沒有 config/ 資料夾時沿用舊位置");
    fs.mkdirSync(path.join(d, "config"));
    assert.equal(cfgPath(d, "app-config.json"), path.join(d, "config", "app-config.json"), "有 config/ 資料夾，新檔放那裡");
    fs.writeFileSync(path.join(d, "relay-config.json"), "{}");
    assert.equal(cfgPath(d, "relay-config.json"), path.join(d, "relay-config.json"));
    fs.writeFileSync(path.join(d, "config", "relay-config.json"), "{}");
    assert.equal(cfgPath(d, "relay-config.json"), path.join(d, "config", "relay-config.json"));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("搬移設定檔：預覽不動檔案、搬完內容一致、原檔保留為 .moved、可還原", () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, "app-config.json"), '{"port":8706}');
    fs.writeFileSync(path.join(d, "projects.json"), '{"projects":[]}');
    assert.equal(plan(d).filter((p) => p.hasLegacy).length, 2);
    assert.equal(fs.existsSync(path.join(d, "config", "app-config.json")), false, "預覽不動檔案");
    const r = apply(d);
    assert.equal(r.filter((x) => x.result === "已搬").length, 2);
    assert.equal(fs.readFileSync(path.join(d, "config", "app-config.json"), "utf8"), '{"port":8706}');
    assert.equal(fs.existsSync(path.join(d, "app-config.json")), false);
    assert.equal(fs.existsSync(path.join(d, "app-config.json.moved")), true);
    assert.equal(cfgPath(d, "app-config.json"), path.join(d, "config", "app-config.json"));
    undo(d);
    assert.equal(fs.readFileSync(path.join(d, "app-config.json"), "utf8"), '{"port":8706}');
    assert.equal(fs.existsSync(path.join(d, "config", "app-config.json")), false);
    assert.equal(cfgPath(d, "app-config.json"), path.join(d, "app-config.json"));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
