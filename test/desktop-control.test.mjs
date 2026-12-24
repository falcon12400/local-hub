// 電腦操控插件：沒啟用、內容變過就不能用；啟用只能在電腦做。
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPlugins } from "../src/plugins.mjs";

const catalog = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins");

test("電腦操控：安裝後停用、啟用後才放行、改過內容就停", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "dc-"));
  try {
    const plugins = createPlugins({ dataDir: data, catalogDir: catalog });
    assert.strictEqual(plugins.installOfficial("desktop-control").ok, true);
    const dir = path.join(data, "plugins", "desktop-control");
    const { blockedReason } = await import(pathToFileURL(path.join(dir, "src", "gate.mjs")).href);
    const info = () => plugins.list()[0];
    assert.strictEqual(info().computerOnly, true);
    assert.strictEqual(info().state, "disabled");
    assert.match(blockedReason(), /沒有啟用/);
    const run = spawnSync(process.execPath, [path.join(dir, "dg.mjs"), "list_windows"], { encoding: "utf8" });
    assert.strictEqual(run.status, 4);
    assert.strictEqual(plugins.enable("desktop-control", info().hash).ok, true);
    assert.strictEqual(blockedReason(), null);
    fs.appendFileSync(path.join(dir, "SAFETY.md"), "x");
    assert.match(blockedReason(), /變過/);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});
