// 訊息插隊（2026-11-24）：priority 大的先送；同一個對話一次一則；expedite 只能用在還在排隊的訊息。dryRun，不碰真的對話。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelay } from "../src/relay/relay.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = "claude:00000000-0000-4000-8000-000000000002";

function setup(onLog) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-prio-"));
  fs.writeFileSync(path.join(dir, "relay-config.json"), JSON.stringify({ dryRun: true, allowedTargets: [T] }));
  return { dir, relay: createRelay({ dataDir: dir, ...(onLog ? { onLog } : {}) }) };
}
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(50); } return false; }

test("使用者的訊息排在 Agent 前面；urgent（20）排在使用者前面", async () => {
  const handled = []; // 處理順序看紀錄，不看時間戳（快的機器同一毫秒會送完好幾則）
  const { relay } = setup((line) => { const m = line.match(/dry-run 處理 #(\d+)/); if (m) handled.push(Number(m[1])); });
  const a = relay.enqueue({ target: T, source: "agent", text: "a", origin: "agent" });
  const b = relay.enqueue({ target: T, source: "phone", text: "b", origin: "user" });
  const c = relay.enqueue({ target: T, source: "phone", text: "c", origin: "user", priority: 20 });
  assert.equal(relay.get(a).priority, 0);
  assert.equal(relay.get(b).priority, 10);
  assert.ok(await until(() => [a, b, c].every((id) => relay.get(id).status === "delivered")));
  assert.deepEqual(handled, [c, b, a]);
  relay.stop();
});

test("expedite：等待中的訊息改成 20 並立即處理；已送達的回錯誤", async () => {
  const { dir, relay } = setup();
  const db = new DatabaseSync(path.join(dir, "relay.sqlite"));
  // 先擋住：插入一筆「等待中、2 分鐘後才重試」的訊息（直接寫資料庫，不觸發 tick）
  const id = Number(db.prepare("INSERT INTO messages (created_at, source, target, text, status, next_try_at, origin, wake, priority) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(new Date().toISOString(), "agent", T, "x", "waiting", new Date(Date.now() + 120000).toISOString(), "agent", "never", 0).lastInsertRowid);
  await sleep(300);
  assert.equal(relay.get(id).status, "waiting");
  const r = relay.expedite(id);
  assert.equal(r.ok, true);
  assert.equal(r.item.priority, 20);
  assert.ok(await until(() => relay.get(id).status === "delivered"));
  assert.equal(relay.expedite(id).ok, false);
  assert.equal(relay.expedite(99999).ok, false);
  relay.stop();
});

test("retry：failed／cancelled 重新排隊並送出；其他狀態回錯誤", async () => {
  const { dir, relay } = setup();
  const db = new DatabaseSync(path.join(dir, "relay.sqlite"));
  const id = Number(db.prepare("INSERT INTO messages (created_at, source, target, text, status, next_try_at, origin, wake, priority) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(new Date().toISOString(), "phone", T, "x", "failed", new Date().toISOString(), "user", "never", 10).lastInsertRowid);
  assert.equal(relay.retry(id).ok, true);
  assert.ok(await until(() => relay.get(id).status === "delivered"));
  assert.equal(relay.retry(id).ok, false);
  assert.equal(relay.retry(99999).ok, false);
  relay.stop();
});

test("external：轉接器直接送的紀錄不會再被佇列處理（避免 Codex 重複送）", async () => {
  const { relay } = setup();
  const id = relay.enqueue({ target: "codex:01a200a4-8a60-7300-97b1-ab2baa6bb682", source: "phone", text: "x", origin: "user", external: true });
  await sleep(300);
  const m = relay.get(id);
  assert.equal(m.status, "delivered"); assert.equal(m.attempts, 0); assert.equal(m.log, null);
  relay.retarget(id, "agy:00000000-0000-4000-8000-000000000003");
  assert.equal(relay.get(id).target, "agy:00000000-0000-4000-8000-000000000003");
  relay.stop();
});

test("來源正式對話 id 會隨訊息保存，供回覆自動回送使用", () => {
  const { relay } = setup();
  const sourceConversation = "codex:01a26d49-04b8-7bf1-8a0c-1c50090a552d";
  const id = relay.enqueue({ target: T, source: "腳本設計與自動化", sourceConversation, text: "❓ 請回覆", origin: "agent", external: true });
  assert.equal(relay.get(id).source, "腳本設計與自動化");
  assert.equal(relay.get(id).sourceConversation, sourceConversation);
  relay.stop();
});
