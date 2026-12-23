import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelay } from "../src/relay/relay.mjs";

test("已用 send 回覆的判斷：比對 source_conv 與內文「回覆 #N」，不只比對署名（對話管理漏洞 #178 第 1 步）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentafter-"));
  const relay = createRelay({ dataDir: dir });
  const db = new DatabaseSync(path.join(dir, "relay.sqlite"));
  const cols = db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name);
  const ins = (o) => { const keys = Object.keys(o).filter((k) => cols.includes(k)); db.prepare(`INSERT INTO messages (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => o[k])); };
  const base = { origin: "agent", status: "delivered", wake: "never", attempts: 0, created_at: "2026-12-22T08:00:10.000Z", updated_at: "2026-12-22T08:00:10.000Z", next_try_at: "2026-12-22T08:00:10.000Z" };
  ins({ ...base, id: 10, target: "claude:主持", source: "Antigravity 本機整合平台", source_conv: "agy:05c8ed67-aaaa", text: "✅ 回覆 #4471：寫好了" });
  ins({ ...base, id: 11, target: "claude:別人", source: "某某", source_conv: null, text: "✅ 回覆 #900：好" });
  const names = ["agy:05c8ed67-aaaa", "本機整合平台（Antigravity）"];
  assert.equal(relay.sentAfter(names, "claude:主持", "2026-12-22T08:00:00.000Z"), true, "署名對不上，但 source_conv 對得上");
  assert.equal(relay.sentAfter(["agy:其他"], "claude:主持", "2026-12-22T08:00:00.000Z"), false);
  assert.equal(relay.sentAfter(["agy:其他"], "claude:別人", "2026-12-22T08:00:00.000Z", { replyTo: 900 }), true, "內文寫回覆 #900");
  assert.equal(relay.sentAfter(["agy:其他"], "claude:別人", "2026-12-22T08:00:00.000Z", { replyTo: 90 }), false, "#90 不會誤配 #900");
  assert.equal(relay.sentAfter(names, "claude:主持", "2026-12-22T08:00:20.000Z"), false, "只看時間之後");
  db.close(); relay.stop?.();
});
