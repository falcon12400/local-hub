import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// cli.mjs 也是開機啟動平台的入口（scripts/start-hub.vbs → cli.mjs start），語法壞掉平台就起不來
test("cli.mjs 語法正確", () => {
  execFileSync(process.execPath, ["--check", new URL("../src/cli.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")]);
  assert.ok(true);
});
