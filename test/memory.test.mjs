// 專案記憶（2026-11-24）：用假的 timeline 與假模型，確認整理、備份、產生 CLAUDE.md、不覆寫別人的 CLAUDE.md、共用記憶新增。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMemory } from "../src/app/memory.mjs";

test("整理專案記憶：寫入、備份、產生 CLAUDE.md，cursor 往前走", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-mem-"));
  const root = path.join(dir, "mem"), home = path.join(dir, "home"), cwdA = path.join(dir, "convA"), cwdB = path.join(dir, "convB");
  for (const d of [home, cwdA, cwdB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cwdB, "CLAUDE.md"), "# 別人寫的\n");
  const old = new Date(Date.now() - 3 * 3600000).toISOString();
  const items = { "claude:A": [1, 2, 3, 4, 5].map((seq) => ({ seq, role: seq % 2 ? "user" : "assistant", kind: "text", final: true, at: old, text: `第 ${seq} 則：和 Codex「整理資料」一起維護` })) };
  const timeline = { refresh: async () => {}, lastSeq: (id) => (items[id] || []).length, page: (id, { after }) => ({ items: (items[id] || []).filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const projects = { load: () => [{ id: "p1", name: "網站", conversations: ["claude:A", "claude:B", "codex:x"] }] };
  const convState = () => ({ A: { cwd: cwdA }, B: { cwd: cwdB } });
  const calls = [];
  const runModel = async (prompt, input) => { calls.push(input); return { ok: true, text: JSON.stringify({ memory: "# 專案記憶：網站\n\n## 合作與分工\n- 2026-11-24 和 Codex「整理資料」一起維護", shared: ["使用者喜歡簡短回覆"], changes: "新增合作對象" }) }; };
  const mem = createMemory({ dataDir: dir, projects, timeline, convState, config: () => ({ memory: { root, claudeHome: home } }), runModel });
  const r = await mem.consolidate(projects.load()[0]);
  assert.equal(r.changed, true); assert.equal(r.count, 5);
  assert.match(calls[0], /第 5 則/);
  const pf = path.join(root, "專案", "網站.md");
  assert.match(fs.readFileSync(pf, "utf8"), /一起維護/);
  // A 的 CLAUDE.md 由平台產生；B 原本有別人寫的，不覆寫；共用記憶產生到 home\CLAUDE.md
  assert.match(fs.readFileSync(path.join(cwdA, "CLAUDE.md"), "utf8"), /local-hub:generated-memory[\s\S]*一起維護/);
  assert.equal(fs.readFileSync(path.join(cwdB, "CLAUDE.md"), "utf8"), "# 別人寫的\n");
  assert.match(fs.readFileSync(path.join(home, "CLAUDE.md"), "utf8"), /使用者喜歡簡短回覆/);
  assert.match(fs.readFileSync(path.join(root, "變更紀錄.md"), "utf8"), /網站｜新增合作對象｜共用 \+1/);
  // 第二次：沒有新內容就不呼叫模型
  const r2 = await mem.consolidate(projects.load()[0], { force: true });
  assert.equal(r2.skipped, "沒有新內容"); assert.equal(calls.length, 1);
  // 模型回傳壞掉：不改檔
  items["claude:A"].push({ seq: 6, role: "user", kind: "text", final: true, at: old, text: "新的" });
  const bad = createMemory({ dataDir: dir, projects, timeline, convState, config: () => ({ memory: { root, claudeHome: home } }), runModel: async () => ({ ok: true, text: "不是 JSON" }) });
  const before = fs.readFileSync(pf, "utf8");
  assert.ok((await bad.consolidate(projects.load()[0], { force: true })).error);
  assert.equal(fs.readFileSync(pf, "utf8"), before);
});

test("巡檢條件：還在進行中（最後一則太新）不整理", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-mem-"));
  const now = new Date().toISOString();
  const items = [1, 2, 3, 4, 5].map((seq) => ({ seq, role: "user", kind: "text", final: true, at: now, text: "x" }));
  const timeline = { refresh: async () => {}, lastSeq: () => 5, page: (id, { after }) => ({ items: items.filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const projects = { load: () => [{ id: "p1", name: "P", conversations: ["claude:A"] }] };
  let called = false;
  const mem = createMemory({ dataDir: dir, projects, timeline, convState: () => ({}), config: () => ({ memory: { root: path.join(dir, "m"), claudeHome: path.join(dir, "h") } }), runModel: async () => { called = true; return { ok: false, error: "x" }; } });
  assert.equal((await mem.consolidate(projects.load()[0])).skipped, "還在進行中，等閒置");
  assert.equal(called, false);
});

test("訊號模式：只在 AI 回覆有「📝 記憶」標記時才呼叫模型；共用與專案分開；不在專案的對話用對話名稱", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-mem-"));
  const root = path.join(dir, "mem"), home = path.join(dir, "home"), cwdA = path.join(dir, "A"), cwdS = path.join(dir, "S");
  for (const d of [home, cwdA, cwdS]) fs.mkdirSync(d, { recursive: true });
  const items = { "claude:A": [], "claude:Solo": [] };
  const push = (id, role, text) => items[id].push({ seq: items[id].length + 1, role, kind: "text", final: true, at: "2026-11-24T05:00:00Z", text });
  push("claude:A", "assistant", "舊的回覆\n📝 記憶：舊標記不要回溯");
  const timeline = { refresh: async () => {}, lastSeq: (id) => items[id].length, page: (id, { after }) => ({ items: items[id].filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const projects = { load: () => [{ id: "p1", name: "網站", conversations: ["claude:A"] }] };
  const calls = [];
  const runModel = async (prompt, input) => { calls.push(input); const title = input.includes("共用記憶") ? "# 共用記憶" : input.includes("專案記憶：Solo") ? "# 專案記憶：Solo" : "# 專案記憶：網站"; return { ok: true, text: JSON.stringify({ memory: `${title}\n- 2026-11-24 ${input.split("【這次要加入的事項】")[1].match(/）(.+)/)[1]}`, changes: "加入" }) }; };
  const mem = createMemory({ dataDir: dir, projects, timeline, convState: () => ({ A: { cwd: cwdA }, Solo: { cwd: cwdS } }), config: () => ({ memory: { root, claudeHome: home } }), runModel });
  await mem.tick(); // 第一次：記下位置，不回溯
  assert.equal(calls.length, 0);
  push("claude:A", "user", "📝 記憶：使用者打的不算");
  push("claude:A", "assistant", "好的。\n📝 記憶：和 Codex「整理資料」一起維護\n📝 共用記憶：使用者喜歡先講結論");
  push("claude:Solo", "assistant", "📝 記憶：Solo 的事");
  await mem.tick();
  assert.equal(calls.length, 3, "網站、Solo、共用各一次");
  assert.match(fs.readFileSync(path.join(root, "專案", "網站.md"), "utf8"), /一起維護/);
  assert.match(fs.readFileSync(path.join(root, "專案", "Solo.md"), "utf8"), /Solo 的事/);
  assert.match(fs.readFileSync(path.join(cwdS, "CLAUDE.md"), "utf8"), /Solo 的事/);
  assert.match(fs.readFileSync(path.join(home, "CLAUDE.md"), "utf8"), /先講結論[\s\S]*長期記憶的標記/);
  assert.ok(!calls.join("").includes("舊標記") && !calls.join("").includes("使用者打的"));
  await mem.tick(); // 沒有新標記：不再呼叫
  assert.equal(calls.length, 3);
});

test("每則回覆都要旗標：沒有就提醒一次（有冷卻）；「📝 記憶：無」不呼叫模型", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-mem-"));
  const items = { "claude:A": [] };
  const push = (role, text, final = true) => items["claude:A"].push({ seq: items["claude:A"].length + 1, role, kind: "text", final, at: "2026-11-24T06:00:00Z", text });
  const timeline = { refresh: async () => {}, lastSeq: (id) => items[id].length, page: (id, { after }) => ({ items: items[id].filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const projects = { load: () => [{ id: "p1", name: "P", conversations: ["claude:A"] }] };
  const reminders = []; let modelCalls = 0;
  const mem = createMemory({ dataDir: dir, projects, timeline, convState: () => ({ A: { cwd: path.join(dir, "A") } }),
    config: () => ({ memory: { root: path.join(dir, "m"), claudeHome: path.join(dir, "h") } }),
    runModel: async () => { modelCalls++; return { ok: false, error: "x" }; }, remind: async (id, text) => reminders.push([id, text]) });
  await mem.tick();
  push("assistant", "工作過程", false);           // 不是回合結束：不檢查
  push("assistant", "回覆一\n🏁 執行：已完成\n📝 記憶：無");      // 有旗標（無）：不提醒、不呼叫模型
  await mem.tick();
  assert.equal(reminders.length, 0); assert.equal(modelCalls, 0);
  push("assistant", "回覆二，忘了旗標");
  await mem.tick();
  assert.equal(reminders.length, 1); assert.equal(reminders[0][0], "claude:A"); assert.match(reminders[0][1], /每一則回覆/);
  push("assistant", "回覆三，又忘了");
  await mem.tick();
  assert.equal(reminders.length, 1, "冷卻中不再提醒");
});

test("整體整理：條數接近上限才整理；整理後太少不採用；整理過沒變動不重複", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-mem-"));
  const root = path.join(dir, "m");
  const timeline = { refresh: async () => {}, lastSeq: () => 0, page: () => ({ items: [], hasMore: false }) };
  const projects = { load: () => [{ id: "p1", name: "P", conversations: ["claude:A"] }] };
  let reply = null, calls = 0;
  const mem = createMemory({ dataDir: dir, projects, timeline, convState: () => ({}), config: () => ({ memory: { root, claudeHome: path.join(dir, "h"), maxBullets: 10 } }),
    runModel: async () => { calls++; return { ok: true, text: JSON.stringify(reply) }; } });
  mem.ensureFiles();
  fs.writeFileSync(path.join(root, "共用.md"), "# 共用\n- 2026-11-24 a\n"); // 1 條：不用整理
  const pf = path.join(root, "專案", "P.md");
  fs.writeFileSync(pf, "# 專案記憶：P\n" + Array.from({ length: 9 }, (_, i) => `- 2026-11-0${i + 1} 事項 ${i}`).join("\n") + "\n");
  reply = { memory: "# 專案記憶：P\n- 2026-11-01 只剩一條", changes: "砍太多" };
  const bad = await mem.tidyDue();
  assert.match(bad.error, /條數太少/); assert.equal(calls, 1);
  assert.match(fs.readFileSync(pf, "utf8"), /事項 8/, "不採用就不改檔");
  fs.appendFileSync(pf, "- 2026-11-10 新事項\n"); // 有變動才會再試
  reply = { memory: "# 專案記憶：P\n" + Array.from({ length: 6 }, (_, i) => `- 2026-11-0${i + 1} 合併後 ${i}`).join("\n"), changes: "合併重複" };
  const ok = await mem.tidyDue();
  assert.equal(ok.after, 6); assert.match(fs.readFileSync(pf, "utf8"), /合併後 5/);
  assert.match(fs.readFileSync(path.join(root, "變更紀錄.md"), "utf8"), /整體整理 10 → 6 條/);
  assert.equal(await mem.tidyDue(), null, "整理後沒變動、也沒接近上限：不再整理");
});

test("記憶關著：仍提醒漏寫的狀態燈，不收記憶、不呼叫模型、不寫 CLAUDE.md", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mem-off-"));
  const items = [];
  const timeline = { refresh: async () => {}, lastSeq: () => 0, page: (id, { after }) => ({ items: items.filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const reminders = [];
  const home = path.join(dir, "home");
  const mem = createMemory({ dataDir: dir, projects: { load: () => [] }, timeline, convState: () => ({ A: { cwd: dir } }),
    config: () => ({ memory: { enabled: false, claudeHome: home, root: path.join(dir, "m") } }),
    runModel: async () => { throw new Error("不該呼叫模型"); }, remind: async (id, text) => reminders.push(text) });
  await mem.tick(); // 第一次：記下位置
  items.push({ seq: 1, role: "assistant", kind: "text", final: true, at: new Date().toISOString(), text: "做好了" });
  await mem.tick();
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /🏁 執行/);
  assert.doesNotMatch(reminders[0], /📝/);
  assert.equal(fs.existsSync(path.join(home, "CLAUDE.md")), false);
});

test("標了需要使用者處理卻沒登記問題：提醒一次；已登記就不提醒", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mem-ask-"));
  const items = [];
  const timeline = { refresh: async () => {}, lastSeq: () => 0, page: (id, { after }) => ({ items: items.filter((x) => x.seq > (after ?? 0)), hasMore: false }) };
  const reminders = []; let open = false;
  const mem = createMemory({ dataDir: dir, projects: { load: () => [] }, timeline, convState: () => ({ A: { cwd: dir } }),
    config: () => ({ memory: { enabled: false, claudeHome: path.join(dir, "h"), root: path.join(dir, "m") } }),
    runModel: async () => { throw new Error("不該呼叫模型"); }, remind: async (id, text) => reminders.push(text), hasOpenQuestion: () => open });
  await mem.tick();
  const reply = (seq, text) => items.push({ seq, role: "assistant", kind: "text", final: true, at: new Date().toISOString(), text });
  reply(1, "要不要升級？\n🏁 執行：需要使用者處理");
  await mem.tick();
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /ask-user-decision/);
  reply(2, "還是要升級嗎？\n🏁 執行：需要使用者處理");
  await mem.tick();
  assert.equal(reminders.length, 1, "同一個對話 6 小時內只提醒一次");
  open = true; reply(3, "已登記問題\n🏁 執行：需要使用者處理");
  await mem.tick();
  assert.equal(reminders.length, 1);
});
