import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { platformLog, phoneLog, routeOnly } from "../src/app/feedback-logs.mjs";

test("平台紀錄只重組認得的格式，不帶對話名稱、路徑與原文", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fbl-"));
  const at = Date.parse("2026-12-25T08:00:00.000Z");
  fs.writeFileSync(path.join(dir, "perf.log"), [
    "[2026-12-25T07:58:00.000Z] 慢請求 1169 ms app GET /app/v1/conversations/claude%3A%E7%A7%98%E5%AF%86/messages → 200",
    "[2026-12-25T07:59:00.000Z] 事件迴圈停頓 960 ms；停頓期間仍在處理：秘密專案",
    "[2026-12-25T07:59:30.000Z] 送訊排入 秘密內容",
    "[2026-12-25T06:00:00.000Z] 事件迴圈停頓 111 ms",
  ].join("\n"));
  const out = platformLog({ logsDir: dir, homeDir: dir, atMs: at, now: () => at + 3_600_000 });
  assert.match(out, /慢請求 1169ms GET \/app\/v1\/conversations\/\*\/messages → 200/);
  assert.match(out, /平台停頓 960ms/);
  assert.doesNotMatch(out, /秘密|%E7|111ms/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("手機紀錄拿掉網址、主機、對話代號、路徑與中文", () => {
  const out = phoneLog([{ atMs: 0, event: "upload-or-send-failed", detail: "https://example.invalid/x claude:秘密 id=abc 100.1.2.3:8706 C:\\example\\a 王小明" }]);
  assert.doesNotMatch(out, /example|秘密|abc|100\.1|王小明/);
  assert.match(out, /upload-or-send-failed/);
  assert.equal(routeOnly("/app/v1/attachments/x.png?t=1"), "/app/v1/attachments/*");
});
