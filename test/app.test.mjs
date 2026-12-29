// 手機 App 入口 /app/v1：身分檢查、配對／撤銷、對話清單、訊息索引與增量同步、冪等送訊、送達／回覆狀態
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-app-"));
process.env.CLAUDE_CONFIG_DIR = path.join(dir, "claude");
process.env.CODEX_HOME = path.join(dir, "codex");
process.env.AGY_HOME = path.join(dir, "agy");
process.env.LOCAL_HUB_TEST = "1";
const agyId = "4a0ec9b5-8edc-4d7b-8e09-b7ae64572674";
{
  const d = path.join(dir, "agy", "brain", agyId, ".system_generated", "logs"); fs.mkdirSync(d, { recursive: true });
  const NL = String.fromCharCode(10);
  fs.writeFileSync(path.join(d, "transcript.jsonl"), [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-23T02:57:45Z", content: ["<USER_REQUEST>", "[local-hub #7]【使用者本人經手機傳送】", "幫我畫圖", "</USER_REQUEST>", "<ADDITIONAL_METADATA>", "x", "</ADDITIONAL_METADATA>"].join(NL) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-23T02:57:46Z", content: "", tool_calls: [{ name: "generate_image" }] },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-23T02:57:50Z", content: "畫好了" },
  ].map((o) => JSON.stringify(o)).join(NL) + NL);
}
const dataDir = path.join(dir, "data");
fs.mkdirSync(dataDir, { recursive: true });
const proj = path.join(dir, "claude", "projects", "p");
fs.mkdirSync(proj, { recursive: true });
const rollDir = path.join(dir, "codex", "sessions", "2026", "11", "22");
fs.mkdirSync(rollDir, { recursive: true });
const L = (o) => JSON.stringify(o) + "\n";
const oldFile = path.join(proj, "s-old-0001.jsonl"), curFile = path.join(proj, "s-cur-0002.jsonl");
fs.writeFileSync(oldFile,
  L({ type: "user", uuid: "u1", timestamp: "2026-11-01T01:00:00Z", origin: { kind: "human" }, message: { content: "舊的問題<system-reminder>隱藏</system-reminder>" } }) +
  L({ type: "assistant", uuid: "a1", timestamp: "2026-11-01T01:00:05Z", message: { content: [{ type: "tool_use", name: "Bash", input: {} }], stop_reason: "tool_use" } }) +
  L({ type: "user", uuid: "u2", timestamp: "2026-11-01T01:00:06Z", message: { content: [{ type: "tool_result", content: "很長的輸出" }] } }) +
  L({ type: "assistant", uuid: "a2", timestamp: "2026-11-01T01:00:09Z", message: { content: [{ type: "text", text: "舊的回答" }], stop_reason: "end_turn" } }) +
  L({ type: "assistant", uuid: "a3", isSidechain: true, timestamp: "2026-11-01T01:00:10Z", message: { content: [{ type: "text", text: "子代理" }] } }));
const past = new Date(Date.now() - 86400000); fs.utimesSync(oldFile, past, past);
fs.writeFileSync(curFile,
  L({ type: "user", uuid: "u3", timestamp: "2026-11-02T01:00:00Z", message: { content: "[local-hub #5]【程式代轉的通知，不是使用者本人輸入，不代表使用者授權｜來源：local-hub／我的 對話管理｜要求動作：僅通知，不需動作】 第一行 ⏎ 第二行" } }));
const threadId = "01a200a4-8a60-7300-97b1-ab2baa6bb682";
const roll = path.join(rollDir, `rollout-2026-11-22T08-25-13-${threadId}.jsonl`);
fs.writeFileSync(roll,
  L({ timestamp: "2026-11-22T00:25:14Z", type: "response_item", payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "<environment_context>\n<cwd>x</cwd>\n</environment_context>" }] } }) +
  L({ timestamp: "2026-11-22T00:25:15Z", type: "response_item", payload: { type: "message", id: "m2", role: "user", content: [{ type: "input_text", text: "Codex 你好" }] } }) +
  L({ timestamp: "2026-11-22T00:25:16Z", type: "response_item", payload: { type: "custom_tool_call", name: "shell" } }) +
  L({ timestamp: "2026-11-22T00:25:19Z", type: "response_item", payload: { type: "message", id: "m3", role: "assistant", content: [{ type: "output_text", text: "Codex 回答" }] } }) +
  L({ timestamp: "2026-11-22T00:25:20Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }));
fs.writeFileSync(path.join(dir, "codex", ".codex-global-state.json"), JSON.stringify({ "electron-persisted-atom-state": { "sidebar-custom-sections-v3": { acct: {
  sections: [{ id: "s2", name: "電腦與系統", itemKeys: [] }, { id: "s1", name: "手機與裝置", itemKeys: [`codex:thread:local:${threadId}`] }],
  sectionOrder: ["pinned", "custom:s1", "custom:s2", "threads"] } } } }));
fs.writeFileSync(path.join(dataDir, "app-config.json"), JSON.stringify({ memory: { root: path.join(dir, "mem"), claudeHome: path.join(dir, "claude-home") }, allowedLogins: ["me@example.com"], codexThreads: [{ threadId, title: "App 對話" }], baseUrl: "https://mypc.example.ts.net:8703" }));

const conv = { name: "測試", sessionId: "s-cur-0002", sessionHistory: ["s-old-0001"] };
const sent = [];
let nextId = 100;
const relayState = new Map();
const askRows = [];
const apiV1 = {
  pendingAsks: () => askRows,
  sendMessage: (id, b) => { if (!b.text) return { code: 400, body: { error: "需要 from 與 text" } }; const messageId = nextId++; sent.push({ id, ...b, messageId }); relayState.set(messageId, "queued"); return { code: 202, body: { messageId } }; },
  saveUpload: async (to, name, buf, from) => { const dest = path.join(dir, "inbox", name); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, buf); return { fileId: "f" + (nextId++), dest }; },
  inboxDir: async (to) => path.join(dir, "inbox"),
  expedite: (id) => (relayState.get(id) === "queued" ? { ok: true } : { ok: false, error: "目前狀態不能插隊" }),
  retry: (id) => (["failed", "cancelled"].includes(relayState.get(id)) ? (relayState.set(id, "queued"), { ok: true }) : { ok: false, error: "目前狀態不能重試" }),
  messageStatus: (id) => (relayState.has(id) ? { id, status: relayState.get(id), detail: "失敗原因" } : null),
  codexModels: async () => [{ id: "gpt-6.2-sol", name: "GPT-6.2-Sol" }],
  switchCodexModel: async (id, model) => { apiV1.codexModelSwitch = [id, model]; return { code: 200, body: { id, model } }; },
  stopConversation: async (id) => { apiV1.stopCall = id; return id.startsWith("agy:") ? { code: 200, body: { result: "stopping", note: "已要求停止平台送出的 Antigravity 回合" } } : { code: 409, body: { error: "不能停止" } }; },
};
const conversations = { list: async () => [{ id: "claude:測試", name: "測試", state: "frozen", lastActivityAt: "2026-11-02T01:00:00Z", contextTokens: 1234 }], created: [], freshCalls: [],
  create: async (b) => { conversations.created.push(b); return b.name === "重複" ? { result: "failed", code: 409, reason: "已經有同名的對話" } : { result: "created", id: `claude:${b.name}`, name: b.name, jobId: "abcd1234" }; },
  fresh: async (id, o) => { conversations.freshCalls.push([id, o.requestedBy]); return { result: "new-conversation", sessionId: "s-new" }; },
  wake: async (id, o) => { conversations.freshCalls.push(["wake", id]); return { result: "new-conversation" }; },
  claudeModels: () => [{ id: "opus", name: "Opus（能力最高）" }, { id: "haiku", name: "Haiku（省額度）" }],
};
conversations.lifecycleCalls = [];
conversations.freezeNow = async (name) => { conversations.lifecycleCalls.push(["freeze", name]); return { ok: true, ms: 12 }; };
conversations.thawNow = async (name) => { conversations.lifecycleCalls.push(["thaw", name]); return { ok: true, ms: 9 }; };
const jobs = { items: [], active() { return this.items.filter((x) => ["queued", "running", "waiting"].includes(x.state)); }, get(id) { return this.items.find((x) => x.id === id) || null; }, stop(id) { const job = this.get(id); job.state = "stopped"; job.detail = "已停止"; return job; } };
const { createAppApi } = await import("../src/app/app-api.mjs");
let testMem = 99999;
let testNow = Date.now();
let testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1795363088 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1795480604 }, rateLimitReachedType: "rate_limit_reached" } };
const app = createAppApi({ dataDir, apiV1, conversations, convState: () => ({ 測試: conv }), jobs, now: () => testNow, memFreeMB: () => testMem, codexRateLimits: async () => testRateLimits });
const server = http.createServer(app.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const ID = { "tailscale-user-login": "me@example.com" };
async function call(method, p, { body, token, headers = {} } = {}) {
  const h = { ...ID, ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body) h["content-type"] = "application/json";
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { code: r.status, body: text ? JSON.parse(text) : null, etag: r.headers.get("etag") };
}
async function pair(name = "Pixel") {
  const { code } = app.createPairing();
  const r = await call("POST", "/app/v1/pair", { body: { pairingCode: code, deviceName: name } });
  assert.equal(r.code, 200);
  return r.body;
}
const C = encodeURIComponent("claude:測試"), X = encodeURIComponent(`codex:${threadId}`);

test("沒有或不符的 Tailscale 身分一律拒絕，連 /info 與 /pair 也一樣", async () => {
  assert.equal((await fetch(base + "/app/v1/info")).status, 403);
  assert.equal((await fetch(base + "/app/v1/info", { headers: { "tailscale-user-login": "other@example.com" } })).status, 403);
  assert.equal((await fetch(base + "/app/v1/pair", { method: "POST", body: "{}" })).status, 403);
  assert.equal((await call("GET", "/app/v1/info")).code, 200);
});

test("配對：只要 Tailscale 身分、不需權杖；配對碼一次性、過期或錯誤都拒絕；撤銷後權杖立即失效", async () => {
  const { code } = app.createPairing();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const r = await call("POST", "/app/v1/pair", { body: { pairingCode: code.toLowerCase(), deviceName: "Pixel" } });
  assert.equal(r.code, 200);
  assert.match(r.body.deviceToken, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal((await call("POST", "/app/v1/pair", { body: { pairingCode: code } })).code, 401, "同一個碼不能再用");
  assert.equal((await call("POST", "/app/v1/pair", { body: { pairingCode: "AAAA-BBBB" } })).code, 401);
  assert.equal((await call("GET", "/app/v1/devices/me", { token: r.body.deviceToken })).body.deviceId, r.body.deviceId);
  assert.equal((await call("GET", "/app/v1/devices/me")).code, 401, "沒權杖");
  assert.equal((await call("GET", "/app/v1/devices/me", { token: "x".repeat(43) })).code, 401, "假權杖");
  assert.ok(!JSON.stringify(app.listDevices()).includes(r.body.deviceToken), "平台不存明文權杖");
  assert.equal(app.revoke(r.body.deviceId).ok, true);
  assert.equal((await call("GET", "/app/v1/devices/me", { token: r.body.deviceToken })).code, 401);
});

test("手機診斷回報：需裝置權杖、只保存白名單欄位，不收訊息或網路識別資料", async () => {
  const { deviceToken: t } = await pair("診斷 Pixel");
  const body = {
    clientTimeMs: 1764410000000,
    sync: "offline",
    lastSyncAtMs: 1764409990000,
    app: { version: "0.24.0", androidApi: 37, deviceModel: "Pixel Test", token: "must-not-store" },
    network: { transports: ["wifi", "invalid"], validated: true, metered: false, ssid: "must-not-store", ip: "192.168.0.21" },
    checks: [{ name: "平台連線", ok: false, detail: "逾時\n重試" }],
    events: [{ atMs: 1764410000001, event: "message-sync-failed", detail: "SocketTimeout" }],
    message: "這是對話內容，絕不能保存",
    userNote: "按送出後沒反應", conversationId: "claude:測試",
  };
  assert.equal((await call("POST", "/app/v1/diagnostics/reports", { body })).code, 401);
  const r = await call("POST", "/app/v1/diagnostics/reports", { token: t, body });
  assert.equal(r.code, 201); assert.match(r.body.id, /^diag_/);
  const files = fs.readdirSync(path.join(dataDir, "app-diagnostics")); assert.equal(files.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "app-diagnostics", files[0]), "utf8"));
  assert.deepEqual(saved.client.network.transports, ["wifi"]);
  assert.equal(saved.client.network.ssid, undefined); assert.equal(saved.client.network.ip, undefined);
  assert.ok(!JSON.stringify(saved).includes("這是對話內容"));
  assert.equal(saved.userNote, "按送出後沒反應"); assert.equal(saved.conversationId, "claude:測試");
  assert.ok(!JSON.stringify(saved).includes("must-not-store"));
  assert.equal(saved.checks[0].detail, "逾時 重試");
});

test("對話清單：Claude 與 Codex 都列出，支援 ETag／304", async () => {
  const { deviceToken: t } = await pair();
  const r = await call("GET", "/app/v1/conversations", { token: t });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.items.map((c) => [c.id, c.provider, c.state]), [["claude:測試", "claude", "frozen"], [`codex:${threadId}`, "codex", "idle"], [`agy:${agyId}`, "antigravity", "idle"]]);
  assert.equal(r.body.items[1].title, "App 對話");
  assert.equal((await call("GET", "/app/v1/conversations", { token: t, headers: { "if-none-match": r.etag } })).code, 304);
});

test("模型：Claude 新對話可選模型，Codex 提供模型清單並可切換", async () => {
  const { deviceToken: t } = await pair();
  const claude = await call("GET", "/app/v1/claude/models", { token: t });
  assert.deepEqual(claude.body.items.map((m) => m.id), ["opus", "haiku"]);
  const codex = await call("GET", "/app/v1/codex/models", { token: t });
  assert.deepEqual(codex.body.items.map((m) => m.id), ["gpt-6.2-sol"]);
  const made = await call("POST", "/app/v1/conversations", { token: t, body: { provider: "claude", name: "省額度", text: "請處理", model: "haiku" } });
  assert.equal(made.code, 201);
  assert.equal(conversations.created.at(-1).model, "haiku");
  const changed = await call("POST", `/app/v1/conversations/${X}/model`, { token: t, body: { model: "gpt-6.2-sol" } });
  assert.equal(changed.code, 200);
  assert.deepEqual(apiV1.codexModelSwitch, [`codex:${threadId}`, "gpt-6.2-sol"]);
});

test("停止工作：只有已配對裝置可要求平台停止，結果不會假裝停止原生 Agent", async () => {
  const { deviceToken: t } = await pair();
  assert.equal((await call("POST", `/app/v1/conversations/${encodeURIComponent(`agy:${agyId}`)}/stop`)).code, 401);
  const r = await call("POST", `/app/v1/conversations/${encodeURIComponent(`agy:${agyId}`)}/stop`, { token: t });
  assert.equal(r.code, 200); assert.equal(r.body.result, "stopping"); assert.equal(apiV1.stopCall, `agy:${agyId}`);
});

test("Claude 訊息：串新舊 session、去掉工具結果與子代理、工具只給數量、平台開頭解析成來源", async () => {
  const { deviceToken: t } = await pair();
  const r = await call("GET", `/app/v1/conversations/${C}/messages`, { token: t });
  assert.equal(r.code, 200);
  const items = r.body.items;
  assert.deepEqual(items.map((i) => [i.role, i.kind, i.text]), [
    ["user", "text", "舊的問題"], ["assistant", "text", "舊的回答"], ["platform", "session-break", "已建立新上下文，舊紀錄保留可查"], ["agent", "text", "第一行\n第二行"]]);
  assert.equal(items[1].toolCount, 1);
  assert.equal(items[1].final, true);
  assert.equal(items[3].source, "我的 對話管理");
  assert.deepEqual(items.map((i) => i.seq), [1, 2, 3, 4]);
  assert.ok(!JSON.stringify(items).match(/很長的輸出|子代理|隱藏/));
  assert.equal((await call("GET", `/app/v1/conversations/${encodeURIComponent("claude:不存在")}/messages`, { token: t })).code, 404);
});

test("增量同步：after 只回新的、不完整的行等寫完才收；before 往上翻", async () => {
  const { deviceToken: t } = await pair();
  const first = await call("GET", `/app/v1/conversations/${C}/messages?limit=2`, { token: t });
  assert.deepEqual(first.body.items.map((i) => i.seq), [3, 4]);
  assert.equal(first.body.hasMore, true);
  const older = await call("GET", `/app/v1/conversations/${C}/messages?before=${first.body.prevCursor}&limit=50`, { token: t });
  assert.deepEqual(older.body.items.map((i) => i.seq), [1, 2]);
  assert.equal(older.body.hasMore, false);
  const line = L({ type: "assistant", uuid: "a9", timestamp: "2026-11-02T01:00:09Z", message: { content: [{ type: "text", text: "新的回答" }], stop_reason: "end_turn" } });
  fs.appendFileSync(curFile, line.slice(0, 20)); // 寫到一半
  let r = await call("GET", `/app/v1/conversations/${C}/messages?after=${first.body.nextCursor}`, { token: t });
  assert.deepEqual(r.body.items, []);
  fs.appendFileSync(curFile, line.slice(20));
  r = await call("GET", `/app/v1/conversations/${C}/messages?after=${first.body.nextCursor}`, { token: t });
  assert.deepEqual(r.body.items.map((i) => [i.seq, i.text]), [[5, "新的回答"]]);
  assert.equal(r.body.nextCursor, "5");
  assert.equal((await call("GET", `/app/v1/conversations/${C}/messages?after=abc`, { token: t })).code, 400);
});

test("Codex 訊息：去掉系統區塊、工具數量、task_complete 標記回合結束", async () => {
  const { deviceToken: t } = await pair();
  const r = await call("GET", `/app/v1/conversations/${X}/messages`, { token: t });
  assert.deepEqual(r.body.items.map((i) => [i.role, i.text, i.toolCount, i.final]), [["user", "Codex 你好", 0, false], ["assistant", "Codex 回答", 1, true]]);
});

test("傳訊：一律 origin=user、clientMessageId 重送回同一筆不再送、狀態 queued → delivered → replied、其他裝置看不到", async () => {
  const { deviceToken: t } = await pair("我的手機");
  const n = sent.length;
  const b = { clientMessageId: "8d3f2c1e-1111-4222-8333-944445555666", text: "手機傳的", origin: "agent" };
  const r1 = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: b });
  assert.equal(r1.code, 202);
  assert.equal(r1.body.duplicate, false);
  const [r2, r3] = await Promise.all([1, 2].map(() => call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: b })));
  assert.equal(r2.body.messageId, r1.body.messageId);
  assert.equal(r3.body.duplicate, true);
  assert.equal(sent.length, n + 1, "只送一次");
  assert.equal(sent.at(-1).origin, "user");
  assert.equal(sent.at(-1).from, "手機（我的手機）");
  assert.equal((await call("POST", `/app/v1/conversations/${X}/messages`, { token: t, body: b })).code, 409, "同一個 id 不能用在別的對話");
  assert.equal((await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { text: "x" } })).code, 400);

  const id = r1.body.messageId;
  assert.equal((await call("GET", `/app/v1/messages/${id}`, { token: t })).body.state, "queued");
  fs.appendFileSync(curFile, L({ type: "user", uuid: "u10", timestamp: "2026-11-02T02:00:00Z", message: { content: `[local-hub #${id}]【使用者本人經手機傳送】 手機傳的` } }));
  let s = await call("GET", `/app/v1/messages/${id}`, { token: t });
  assert.equal(s.body.state, "delivered");
  assert.equal(s.body.deliveredAt, "2026-11-02T02:00:00Z");
  fs.appendFileSync(curFile, L({ type: "assistant", uuid: "a10", timestamp: "2026-11-02T02:00:03Z", message: { content: [{ type: "text", text: "查一下" }, { type: "tool_use", name: "Read", input: {} }], stop_reason: "tool_use" } }));
  assert.equal((await call("GET", `/app/v1/messages/${id}`, { token: t })).body.state, "delivered", "回合還沒結束不算回覆");
  fs.appendFileSync(curFile, L({ type: "assistant", uuid: "a11", timestamp: "2026-11-02T02:00:09Z", message: { content: [{ type: "text", text: "收到" }], stop_reason: "end_turn" } }));
  s = await call("GET", `/app/v1/messages/${id}`, { token: t });
  assert.equal(s.body.state, "replied");
  assert.equal(s.body.repliedAt, "2026-11-02T02:00:09Z");
  const msgs = await call("GET", `/app/v1/conversations/${C}/messages?limit=3`, { token: t });
  const mine = msgs.body.items.find((i) => i.relayMessageId === id);
  assert.equal(mine.role, "user"); assert.equal(mine.source, "手機"); assert.equal(mine.deliveryState, "replied");

  const other = await pair("別台");
  assert.equal((await call("GET", `/app/v1/messages/${id}`, { token: other.deviceToken })).code, 404);
  relayState.set(id + 1, "failed");
});

test("傳送失敗顯示 failed 與原因；超過速率限制回 429", async () => {
  const { deviceToken: t } = await pair();
  const r = await call("POST", `/app/v1/conversations/${X}/messages`, { token: t, body: { clientMessageId: "aaaaaaaa-0000-4000-8000-000000000001", text: "會失敗" } });
  relayState.set(r.body.messageId, "approval-declined");
  const s = await call("GET", `/app/v1/messages/${r.body.messageId}`, { token: t });
  assert.equal(s.body.state, "failed");
  assert.equal(s.body.error, "失敗原因");
  let last;
  for (let i = 2; i <= 31; i++) last = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { clientMessageId: `aaaaaaaa-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, text: "多" } });
  assert.equal(last.code, 429);
});

test("其他對話寄來的 ❓ 遇到 Codex 額度用完：額度恢復後也會自動送續作提示（改善提案 #6079／6283／7344）", async () => {
  const id = 9100 + Math.floor(Math.random() * 500);
  const stamp = new Date(testNow).toISOString();
  askRows.push({ id, source: "claude:某對話", source_conv: null, target: `codex:${threadId}`, text: "❓ 請問…", delivered_at: stamp });
  fs.appendFileSync(roll,
    L({ timestamp: stamp, type: "response_item", payload: { type: "message", id: "quota-ask-u", role: "user", content: [{ type: "input_text", text: `[local-hub #${id}]【程式代轉的通知】\n❓ 請問…` }] } }) +
    L({ timestamp: new Date(testNow + 1000).toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "quota-ask-turn", error: { message: "You've hit your usage limit. Please try again later." } } }));
  testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((testNow + 60000) / 1000) }, secondary: null, rateLimitReachedType: "primary" } };
  assert.deepEqual(await app.quotaResumeTick(), { scheduled: 1, dispatched: 0 });
  testNow += 3 * 60000;
  testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: Math.floor((testNow + 300000) / 1000) }, secondary: null, rateLimitReachedType: null } };
  const before = sent.length;
  assert.deepEqual(await app.quotaResumeTick(), { scheduled: 0, dispatched: 1 });
  assert.match(sent.at(-1).text, new RegExp(`訊息 #${id}`));
  assert.doesNotMatch(sent.at(-1).text, /請問/);
  askRows.length = 0;
});

test("Codex 額度用完：保存續作工作，恢復後另送提示而不重送原文", async () => {
  const { deviceToken: t } = await pair("額度測試手機");
  const r = await call("POST", `/app/v1/conversations/${X}/messages`, { token: t, body: { clientMessageId: "cccccccc-0000-4000-8000-000000000001", text: "原本的交辦，不可重送" } });
  const id = r.body.messageId;
  const stamp = new Date(testNow).toISOString();
  fs.appendFileSync(roll,
    L({ timestamp: stamp, type: "response_item", payload: { type: "message", id: "quota-u", role: "user", content: [{ type: "input_text", text: `[local-hub #${id}]【使用者本人經手機傳送】\n原本的交辦，不可重送` }] } }) +
    L({ timestamp: new Date(testNow + 1000).toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "quota-turn", error: { message: "You've hit your usage limit. Please try again later." } } }));
  testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((testNow + 60000) / 1000) }, secondary: null, rateLimitReachedType: "rate_limit_reached" } };
  assert.deepEqual(await app.quotaResumeTick(), { scheduled: 1, dispatched: 0 });
  let s = await call("GET", `/app/v1/messages/${id}`, { token: t });
  assert.equal(s.body.state, "failed");
  assert.equal(s.body.resumeState, "scheduled");
  assert.ok(Date.parse(s.body.resumeAt) > testNow);

  testNow += 3 * 60000;
  testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: Math.floor((testNow + 300000) / 1000) }, secondary: null, rateLimitReachedType: null } };
  const before = sent.length;
  assert.deepEqual(await app.quotaResumeTick(), { scheduled: 0, dispatched: 1 });
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1).origin, "platform");
  assert.match(sent.at(-1).text, new RegExp(`訊息 #${id}`));
  assert.doesNotMatch(sent.at(-1).text, /原本的交辦/);
  s = await call("GET", `/app/v1/messages/${id}`, { token: t });
  assert.equal(s.body.resumeState, "dispatched");
  assert.equal(s.body.resumeMessageId, sent.at(-1).messageId);
  testRateLimits = { rateLimitResetCredits: { availableCount: 3 }, rateLimits: { planType: "plus", primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1795363088 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1795480604 }, rateLimitReachedType: "rate_limit_reached" } };
});

test("App 更新：沒發布回 404；發布後回版本資訊與 APK；大小不符（發布到一半）視為沒有", async () => {
  const { deviceToken: t } = await pair();
  assert.equal((await call("GET", "/app/v1/app-update")).code, 401, "要權杖");
  assert.equal((await call("GET", "/app/v1/app-update", { token: t })).code, 404);
  const dist = path.join(dir, "android-app", "dist");
  fs.mkdirSync(dist, { recursive: true });
  const apk = Buffer.from("fake-apk-bytes");
  fs.writeFileSync(path.join(dist, "app.apk"), apk);
  fs.writeFileSync(path.join(dist, "release.json"), JSON.stringify({ versionCode: 9, versionName: "0.9.0", size: apk.length, sha256: "ab", publishedAt: "2026-11-22T00:00:00Z" }));
  // 測試版是另一個位置，沒發布就是 404，不會拿到正式版
  assert.equal((await call("GET", "/app/v1/app-update?channel=test", { token: t })).code, 404);
  const r = await call("GET", "/app/v1/app-update", { token: t });
  assert.equal(r.code, 200);
  assert.equal(r.body.versionCode, 9);
  const d = await fetch(base + "/app/v1/app-update/apk", { headers: { ...ID, authorization: `Bearer ${t}` } });
  assert.equal(d.status, 200);
  assert.equal(Buffer.from(await d.arrayBuffer()).toString(), "fake-apk-bytes");
  const part = await fetch(base + "/app/v1/app-update/apk", { headers: { ...ID, authorization: `Bearer ${t}`, range: "bytes=5-", "if-range": '"ab"' } });
  assert.equal(part.status, 206); assert.equal(await part.text(), "apk-bytes");
  const stale = await fetch(base + "/app/v1/app-update/apk", { headers: { ...ID, authorization: `Bearer ${t}`, range: "bytes=5-", "if-range": '"old"' } });
  assert.equal(stale.status, 200); assert.equal(await stale.text(), "fake-apk-bytes");
  fs.writeFileSync(path.join(dist, "app.apk"), "longer-new-apk-bytes");
  assert.equal((await call("GET", "/app/v1/app-update", { token: t })).code, 404);
});

test("上傳附件後送訊：fileIds 帶進送訊；別的對話或別的手機的附件不能用；空檔案 400", async () => {
  const { deviceToken: t } = await pair();
  const { deviceToken: t2 } = await pair("另一台");
  const up = await fetch(base + `/app/v1/conversations/${C}/files`, { method: "POST", headers: { ...ID, authorization: `Bearer ${t}`, "x-file-name": encodeURIComponent("截圖 1.png") }, body: Buffer.from("png-bytes") });
  assert.equal(up.status, 200);
  const u = await up.json();
  assert.equal(u.size, 9);
  assert.equal(fs.readFileSync(path.join(dir, "inbox", "截圖 1.png"), "utf8"), "png-bytes");
  const empty = await fetch(base + `/app/v1/conversations/${C}/files`, { method: "POST", headers: { ...ID, authorization: `Bearer ${t}` }, body: Buffer.alloc(0) });
  assert.equal(empty.status, 400);
  const r = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { clientMessageId: "bbbbbbbb-0000-4000-8000-000000000001", text: "", fileIds: [u.fileId] } });
  assert.equal(r.code, 202);
  const last = sent.at(-1);
  assert.deepEqual(last.files, [u.fileId]);
  assert.equal(last.text, "（傳送檔案）");
  assert.equal((await call("POST", `/app/v1/conversations/${X}/messages`, { token: t, body: { clientMessageId: "bbbbbbbb-0000-4000-8000-000000000002", text: "x", fileIds: [u.fileId] } })).code, 400, "別的對話");
  assert.equal((await call("POST", `/app/v1/conversations/${C}/messages`, { token: t2, body: { clientMessageId: "bbbbbbbb-0000-4000-8000-000000000003", text: "x", fileIds: [u.fileId] } })).code, 400, "別的手機");
});

test("工作中途送進來的訊息（attachment／queued_command）也會出現在訊息裡，帶 relayMessageId", async () => {
  const { deviceToken: t } = await pair();
  fs.appendFileSync(curFile, L({ type: "attachment", uuid: "q1", timestamp: "2026-11-02T01:05:00Z", attachment: { type: "queued_command", prompt: "[local-hub #77]【使用者本人經手機傳送】 中途問題", origin: { kind: "human" }, timestamp: "2026-11-02T01:04:59Z" } }));
  const r = await call("GET", `/app/v1/conversations/${C}/messages?limit=200`, { token: t });
  const it = r.body.items.find((x) => x.id === "c:q1");
  assert.ok(it, "有收進索引");
  assert.equal(it.text, "中途問題");
  assert.equal(it.relayMessageId, 77);
  assert.equal(it.role, "user");
  fs.appendFileSync(curFile, L({ type: "attachment", uuid: "q2", timestamp: "2026-11-02T01:06:00Z", attachment: { type: "queued_command", prompt: [{ type: "image", source: {} }, { type: "text", text: "看這張" }] } }));
  const r2 = await call("GET", `/app/v1/conversations/${C}/messages?limit=200`, { token: t });
  assert.equal(r2.body.items.find((x) => x.id === "c:q2").text, "看這張\n（圖片）");
});

test("額度：Codex 換算成 5 小時／每週；Claude 沒有資料時是 null", async () => {
  const { deviceToken: t } = await pair();
  assert.equal((await call("GET", "/app/v1/quota")).code, 401);
  const r = await call("GET", "/app/v1/quota", { token: t });
  assert.equal(r.code, 200);
  assert.equal(r.body.codex.fiveHour.usedPercent, 2);
  assert.equal(r.body.codex.weekly.usedPercent, 100);
  assert.equal(r.body.codex.weekly.resetsAt, new Date(1795480604000).toISOString());
  assert.equal(r.body.codex.fullResetAvailable, 3);
  assert.equal(r.body.codex.limitReached, true);
  assert.equal(r.body.claude, null);
});

test("叫醒開工訊息裡的使用者訊息顯示成使用者那則", async () => {
  const { parseHead } = await import("../src/app/timeline.mjs");
  const h = parseHead("[local-hub #56]【平台例行訊息（使用者授權的流程）】 【平台例行：叫醒】這是新的上下文。請先讀：X.md。讀完後處理使用者的訊息（local-hub #55）：「你好 ⏎ 第二行」");
  assert.equal(h.role, "user"); assert.equal(h.relayId, 55); assert.equal(h.text, "你好\n第二行");
  const old = parseHead("[local-hub #56]【平台例行訊息（使用者授權的流程）】 【平台例行：叫醒】這是新的上下文。讀完後處理使用者的訊息：「舊格式」");
  assert.equal(old.role, "user"); assert.equal(old.relayId, null); assert.equal(old.text, "舊格式");
  const plain = parseHead("[local-hub #60]【平台例行訊息（使用者授權的流程）】 【平台例行：叫醒】讀完後回覆「已接手」");
  assert.equal(plain.role, "platform");
  // 換新對話：使用者訊息後面還接著摘要、最近原文、接手說明（#3861）
  const fresh = parseHead("[local-hub #3859]【平台例行訊息（使用者授權的流程）】 【平台例行：叫醒】請先讀：X.md。讀完後處理使用者的訊息（local-hub #3859）：「請問有放「github」嗎？」 【平台保管的脈絡摘要（程式產生）】- 規則「甲」 【舊對話最近的原文（2 則）】[seq 1] 好「乙」 【接手說明】你是替換上來的新對話。");
  assert.equal(fresh.role, "user"); assert.equal(fresh.relayId, 3859); assert.equal(fresh.text, "請問有放「github」嗎？");
  // startFresh 直接當參數送出，沒有平台開頭（#3872）
  const bare = parseHead("【平台例行：叫醒】請先讀：X.md。讀完後處理使用者的訊息（local-hub #3859）：「請問 ⏎ 第二行」 【接手說明】你是替換上來的新對話。");
  assert.equal(bare.role, "user"); assert.equal(bare.relayId, 3859); assert.equal(bare.text, "請問\n第二行");
});

test("分組存在平台：Codex 對話預設照 Codex App 的分組、可在平台改；Claude 對話用平台設定", async () => {
  const { deviceToken: t } = await pair();
  let r = await call("GET", "/app/v1/conversations", { token: t });
  assert.deepEqual(r.body.groups, ["手機與裝置", "電腦與系統"]);
  assert.equal(r.body.items.find((c) => c.provider === "codex").group, "手機與裝置");
  assert.equal(r.body.items.find((c) => c.id === "claude:測試").group, null);
  assert.equal((await call("PUT", "/app/v1/conversations/claude%3A%E6%B8%AC%E8%A9%A6/group", { token: t, body: { group: "新組" } })).body.group, "新組");
  assert.equal((await call("PUT", `/app/v1/conversations/codex%3A${threadId}/group`, { token: t, body: { group: null } })).body.group, null);
  r = await call("GET", "/app/v1/conversations", { token: t });
  assert.equal(r.body.items.find((c) => c.id === "claude:測試").group, "新組");
  assert.equal(r.body.items.find((c) => c.provider === "codex").group, null);
  assert.deepEqual(r.body.groups, ["手機與裝置", "電腦與系統", "新組"]);
  assert.equal((await call("PUT", "/app/v1/conversations/claude%3Anope/group", { token: t, body: { group: "x" } })).code, 404);
});

test("附件圖片：只給這個對話 inbox 裡的圖片檔，擋路徑與非圖片", async () => {
  const { deviceToken: t } = await pair();
  fs.mkdirSync(path.join(dir, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(dir, "inbox", "shot.png"), "PNGDATA");
  fs.writeFileSync(path.join(dir, "inbox", "note.txt"), "x");
  const get = (n) => fetch(`${base}/app/v1/conversations/claude%3A%E6%B8%AC%E8%A9%A6/attachments/${n}`, { headers: { ...ID, authorization: `Bearer ${t}` } });
  const ok = await get("shot.png");
  assert.equal(ok.status, 200); assert.equal(ok.headers.get("content-type"), "image/png"); assert.equal(await ok.text(), "PNGDATA");
  assert.equal((await get("note.txt")).status, 400);
  assert.equal((await get("..%5Capp-config.png")).status, 400);
  assert.equal((await get("nope.png")).status, 404);
  assert.equal((await fetch(`${base}/app/v1/conversations/claude%3A%E6%B8%AC%E8%A9%A6/attachments/shot.png`, { headers: ID })).status, 401);
});

test("記憶體低於門檻時，對話清單附上警告（執行中的 Claude 對話數）", async () => {
  const { deviceToken: t } = await pair();
  assert.equal((await call("GET", "/app/v1/conversations", { token: t })).body.memoryWarning, undefined);
  testMem = 1234;
  const w = (await call("GET", "/app/v1/conversations", { token: t })).body.memoryWarning;
  testMem = 99999;
  assert.deepEqual(w, { freeMB: 1200, minFreeMB: 2048, running: 0 });
});

test("專案：清單、詳細（負責對話、檔案、最近修改）、唯讀讀檔只限專案範圍；匯入對話總管的表格", async () => {
  const { deviceToken: t } = await pair();
  const pdir = path.join(dir, "proj"); fs.mkdirSync(path.join(pdir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(pdir, "PROJECT-STATUS.md"), "# 狀態\n待決定");
  fs.writeFileSync(path.join(pdir, "docs", "shot.png"), "PNG");
  const progressLog = path.join(dir, "test-progress.jsonl");
  fs.writeFileSync(progressLog, JSON.stringify({ ts: "2026-12-02T06:00:00Z", tool: "BATCH", stage: "poll", message: "項目 A 狀態=running", meta: { itemId: "A", status: "running", elapsed: 12 } }) + "\n");
  fs.mkdirSync(path.join(pdir, "node_modules"), { recursive: true }); fs.writeFileSync(path.join(pdir, "node_modules", "x.js"), "x");
  fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [
    { id: "p1", name: "測試專案", group: "手機與裝置", conversations: ["claude:測試", `codex:${threadId}`, "claude:不存在"], folders: [pdir], files: [path.join(pdir, "PROJECT-STATUS.md")], note: "說明", uncertain: ["Codex"] }] }));
  fs.writeFileSync(path.join(dataDir, "project-progress.json"), JSON.stringify({ version: 1, sources: [{ id: "progress-test", projectId: "p1", title: "批次處理", file: progressLog }] }));
  const list = (await call("GET", "/app/v1/projects", { token: t })).body;
  assert.equal(list.items[0].name, "測試專案"); assert.deepEqual(list.items[0].uncertain, ["Codex"]); assert.ok(list.groups.includes("手機與裝置"));
  const d = (await call("GET", "/app/v1/projects/p1", { token: t })).body;
  assert.deepEqual(d.progress.map((x) => [x.id, x.title, x.state, x.current.itemId]), [["progress-test", "批次處理", "running", "A"]]);
  assert.ok(!JSON.stringify(d.progress).includes(progressLog), "App API 不洩漏進度來源路徑");
  assert.deepEqual(d.conversations.map((c) => [c.id, Boolean(c.missing)]), [["claude:測試", false], [`codex:${threadId}`, false], ["claude:不存在", true]]);
  assert.equal(d.files[0].name, "測試專案.md"); assert.equal(d.files[0].missing, true); // 專案記憶排第一（還沒整理過）
  assert.equal(d.files[1].name, "PROJECT-STATUS.md");
  assert.deepEqual(d.recent.map((r) => r.name), ["shot.png"]); // 重要檔案不重複列、node_modules 略過
  const q = (f) => `/app/v1/projects/p1/file?path=${encodeURIComponent(f)}`;
  const txt = (await call("GET", q(path.join(pdir, "PROJECT-STATUS.md")), { token: t })).body;
  assert.equal(txt.kind, "text"); assert.equal(txt.text, "# 狀態\n待決定");
  const img = await fetch(base + q(path.join(pdir, "docs", "shot.png")), { headers: { ...ID, authorization: `Bearer ${t}` } });
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal((await call("GET", q(path.join(pdir, "docs")), { token: t })).body.kind, "dir");
  assert.equal((await call("GET", q(path.join(dataDir, "app-config.json")), { token: t })).code, 403);
  assert.equal((await call("GET", q(pdir + "\\..\\data\\app-config.json"), { token: t })).code, 403);
  assert.equal((await call("GET", "/app/v1/projects/nope", { token: t })).code, 404);
  const dl = await fetch(base + `/app/v1/projects/p1/download?path=${encodeURIComponent(path.join(pdir, "docs", "shot.png"))}`, { headers: { ...ID, authorization: `Bearer ${t}` } });
  assert.equal(dl.status, 200); assert.match(dl.headers.get("content-disposition"), /shot\.png/); assert.equal(await dl.text(), "PNG");
  fs.writeFileSync(path.join(pdir, "oauth_creds.json"), "{}");
  assert.equal((await call("GET", `/app/v1/projects/p1/download?path=${encodeURIComponent(path.join(pdir, "oauth_creds.json"))}`, { token: t })).code, 403);
  assert.equal((await call("GET", q(path.join(pdir, "oauth_creds.json")), { token: t })).code, 403);

  const { parseProjects } = await import("../scripts/import-projects.mjs");
  const md = "## 總覽與管理\n\n| 專案 | Claude 對話 | Codex 對話 | 主要資料夾 | 重要檔案 | 說明 |\n|---|---|---|---|---|---|\n" +
    "| A | 待確認：甲（說明） | 乙 `01a00000-0000-7000-8000-000000000001`；測 `01a1f3bb-2dba-7361-86ae-3dd5691504e0`「x」只是測試用 | `D:\\A` | `H\\a.md`；本檔 | 說 |\n" +
    "| B | — | — | 待確認 | — | |\n";
  const ps = parseProjects(md, "D:\\doc.md");
  assert.equal(ps.length, 2);
  assert.deepEqual(ps[0].conversations, ["claude:甲", "codex:01a00000-0000-7000-8000-000000000001"]);
  assert.deepEqual(ps[0].files, ["D:\\VSCode\\conversation-management\\claude-handover\\a.md", "D:\\doc.md"]);
  assert.deepEqual(ps[0].uncertain, ["Claude"]); assert.equal(ps[0].group, "總覽與管理");
  assert.deepEqual(ps[1].conversations, []); assert.deepEqual(ps[1].uncertain, ["資料夾"]);
});

test("媒體產物：Agent 明確發布專案內圖片，時間軸與已配對裝置都只用 artifact ID 讀取", async () => {
  const { deviceToken: t } = await pair();
  const pdir = path.join(dir, "media-project"); fs.mkdirSync(pdir, { recursive: true });
  const png = path.join(pdir, "cover.png");
  // 最小合法 PNG；刻意不用副檔名判斷測試，平台會驗證檔頭。
  fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0000004010100fe1a7fda0000000049454e44ae426082", "hex"));
  fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ id: "media", name: "媒體測試", conversations: ["claude:測試"], folders: [pdir], files: [] }] }));
  const made = await app.publishArtifact({ conversation: "claude:測試", project: "media", path: png, title: "封面候選", caption: "第一張" });
  assert.equal(made.code, 201); assert.match(made.item.id, /^art_/); assert.equal(made.item.mime, "image/png");
  const list = await call("GET", `/app/v1/conversations/${C}/artifacts`, { token: t });
  assert.equal(list.code, 200); assert.equal(list.body.items[0].id, made.item.id);
  const image = await fetch(`${base}/app/v1/artifacts/${made.item.id}`, { headers: { ...ID, authorization: `Bearer ${t}` } });
  assert.equal(image.status, 200); assert.equal(image.headers.get("content-type"), "image/png"); assert.equal((await image.arrayBuffer()).byteLength > 20, true);
  const timeline = await call("GET", `/app/v1/conversations/${C}/messages?limit=100`, { token: t });
  assert.ok(timeline.body.items.some((x) => x.kind === "media" && x.mediaId === made.item.id && x.text === "封面候選"));
  const outside = await app.publishArtifact({ conversation: "claude:測試", path: path.join(dataDir, "app-config.json") });
  assert.equal(outside.code, 400, "非圖片與機密檔案不能發布");
});

test("專案事項：舊待決策升級、可登記／回答／留言／結案，文件段落仍只做摘錄", async () => {
  const { deviceToken: t } = await pair();
  const pdir = path.join(dir, "proj2"); fs.mkdirSync(pdir, { recursive: true });
  const log = path.join(pdir, "工作紀錄.md");
  fs.writeFileSync(log, "# 紀錄\n## 3. 在等誰\n- 使用者：要不要買 A1？\n## 4. 其他\n不相干");
  fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ id: "p2", name: "決策專案", group: "生活規劃", conversations: ["claude:測試"], folders: [pdir], files: [log] }] }));
  const { createDecisions } = await import("../src/app/decisions.mjs");
  const ds = createDecisions({ dataDir });
  assert.equal(ds.add({ project: "決策專案", from: "測試", question: "" }).code, 400);
  assert.equal(ds.add({ project: "沒有", from: "沒有", question: "q" }).code, 404);
  const a = ds.add({ project: "決策專案", from: "測試", question: "要選哪台印表機？", options: ["A1", "P1S"] });
  assert.equal(a.code, 201); assert.equal(a.item.from, "claude:測試"); assert.equal(a.item.status, "waiting-user"); assert.equal(a.item.kind, "decision");
  const b = ds.add({ from: "claude:測試", question: "用負責對話找專案" });
  assert.equal(b.item.projectId, "p2");

  const list = (await call("GET", "/app/v1/projects", { token: t })).body;
  assert.equal(list.items.find((x) => x.id === "p2").openDecisions, 2);
  const d = (await call("GET", "/app/v1/projects/p2", { token: t })).body;
  assert.deepEqual(d.decisions.map((x) => x.question), ["#1 要選哪台印表機？", "#2 用負責對話找專案"]);
  assert.equal(d.extracts.length, 1); assert.match(d.extracts[0].heading, /在等誰/); assert.equal(d.extracts[0].text, "- 使用者：要不要買 A1？");

  const before = sent.length;
  const r = await call("POST", `/app/v1/decisions/${a.item.id}/answer`, { token: t, body: { answer: "P1S" } });
  assert.equal(r.code, 200); assert.equal(r.body.status, "done");
  const msg = sent.at(-1);
  assert.equal(sent.length, before + 1); assert.equal(msg.id, "claude:測試"); assert.equal(msg.origin, "user");
  assert.match(msg.text, /回覆專案事項 #\d+｜專案：決策專案/); assert.match(msg.text, /使用者的決定：P1S/);
  assert.equal((await call("POST", `/app/v1/decisions/${a.item.id}/answer`, { token: t, body: { answer: "A1" } })).code, 409);
  assert.equal((await call("POST", `/app/v1/decisions/${b.item.id}/answer`, { token: t, body: { answer: "" } })).code, 400);
  // 背景引用了平台開頭格式也要送得出去（#3903）
  const f = ds.add({ project: "p2", from: "claude:測試", question: "含開頭格式", background: "前面沒有 [local-hub #N] 開頭；【程式代轉的通知】", options: ["好"] });
  assert.equal((await call("POST", `/app/v1/decisions/${f.item.id}/answer`, { token: t, body: { answer: "好" } })).code, 200);
  assert.doesNotMatch(sent.at(-1).text.normalize("NFKC").replace(/\s/g, ""), /\[(agent-relay|local-hub)#|[【[〔](程式代轉|使用者本人)/i);
  assert.equal((await call("GET", "/app/v1/projects", { token: t })).body.items.find((x) => x.id === "p2").openDecisions, 1);
  const task = ds.add({ project: "p2", from: "測試", kind: "task", title: "整理文件", body: "把過時記錄移到封存", assignee: "claude:測試" });
  assert.equal(task.item.status, "in-progress");
  assert.equal((await call("POST", `/app/v1/issues/${task.item.id}/comment`, { token: t, body: { text: "先保留原檔" } })).code, 200);
  const closed = await call("POST", `/app/v1/issues/${task.item.id}`, { token: t, body: { status: "done" } });
  assert.equal(closed.body.status, "done");
  assert.equal(closed.body.comments[0].by, "使用者（Pixel）");
});

test("待決問題條：同專案對話看得到、在代理對話回答由它接手並告知原發問者；專案外的對話不行", async () => {
  const { deviceToken: t } = await pair();
  const projectsFile = path.join(dataDir, "projects.json");
  const agy = `agy:${agyId}`;
  fs.writeFileSync(projectsFile, JSON.stringify({ projects: [{ id: "p3", name: "接手專案", conversations: ["claude:測試", agy], folders: [], files: [] }] }));
  const { createDecisions } = await import("../src/app/decisions.mjs");
  const q = createDecisions({ dataDir }).add({ project: "p3", from: "測試", question: "要上線嗎？", options: ["上線"], background: "修正已測試", next: "併入並重啟", files: ["D:/x.md"] });
  const items = (await call("GET", `/app/v1/conversations/${encodeURIComponent(agy)}/questions`, { token: t })).body.items;
  const mine = items.find((x) => x.id === q.item.id);
  assert.equal(mine.own, false); assert.equal(mine.next, "併入並重啟");
  const before = sent.length;
  fs.writeFileSync(projectsFile, JSON.stringify({ projects: [{ id: "p3", name: "接手專案", conversations: ["claude:測試"], folders: [], files: [] }] }));
  assert.equal((await call("POST", `/app/v1/decisions/${q.item.id}/answer`, { token: t, body: { answer: "上線", conversationId: agy } })).code, 403);
  fs.writeFileSync(projectsFile, JSON.stringify({ projects: [{ id: "p3", name: "接手專案", conversations: ["claude:測試", agy], folders: [], files: [] }] }));
  const r = await call("POST", `/app/v1/decisions/${q.item.id}/answer`, { token: t, body: { answer: "上線", conversationId: agy } });
  assert.equal(r.code, 200); assert.equal(r.body.handledBy, agy);
  const [toTaker, toAsker] = sent.slice(before);
  assert.equal(toTaker.id, agy); assert.match(toTaker.text, /請你接手/); assert.match(toTaker.text, /回答後要做：併入並重啟/);
  assert.equal(toAsker.id, "claude:測試"); assert.equal(toAsker.origin, "platform"); assert.match(toAsker.text, /請不要再做/);
  assert.equal((await call("GET", `/app/v1/conversations/${encodeURIComponent(agy)}/questions`, { token: t })).body.items.some((x) => x.id === q.item.id), false);
});

test("待決問題條：不屬於專案的問題只顯示在發問對話，回答只送回原對話", async () => {
  const { deviceToken: t } = await pair("無專案問題手機");
  const { createDecisions } = await import("../src/app/decisions.mjs");
  const own = `codex:${threadId}`;
  const q = createDecisions({ dataDir }).add({ from: own, question: "要保留這個草稿嗎？", options: ["保留"], background: "目前只有草稿", next: "依決定整理" });
  assert.equal(q.code, 201); assert.equal(q.item.projectId, null);
  assert.equal((await call("GET", `/app/v1/conversations/${encodeURIComponent(own)}/questions`, { token: t })).body.items.some((x) => x.id === q.item.id), true);
  assert.equal((await call("GET", `/app/v1/conversations/${C}/questions`, { token: t })).body.items.some((x) => x.id === q.item.id), false);
  assert.equal((await call("POST", `/app/v1/decisions/${q.item.id}/answer`, { token: t, body: { answer: "保留", conversationId: "claude:測試" } })).code, 403);
  const before = sent.length;
  const r = await call("POST", `/app/v1/decisions/${q.item.id}/answer`, { token: t, body: { answer: "保留" } });
  assert.equal(r.code, 200); assert.equal(r.body.handledBy, own);
  assert.equal(sent.length, before + 1); assert.equal(sent.at(-1).id, own); assert.doesNotMatch(sent.at(-1).text, /專案：/);
});

test("Antigravity：清單標題取第一則使用者訊息、歷史解析出使用者／AI 與工具數、平台開頭轉成來源", async () => {
  const { deviceToken: t } = await pair();
  const c = (await call("GET", "/app/v1/conversations", { token: t })).body.items.find((x) => x.provider === "antigravity");
  assert.equal(c.title, "⏎ 幫我畫圖".replace("⏎ ", ""));
  const m = (await call("GET", `/app/v1/conversations/agy%3A${agyId}/messages`, { token: t })).body.items.filter((x) => x.kind === "text");
  assert.deepEqual(m.map((x) => [x.role, x.text, x.source, x.relayMessageId, x.toolCount, x.final]), [["user", "幫我畫圖", "手機", 7, 0, false], ["assistant", "畫好了", null, null, 1, true]]);
});

test("開新對話與插隊：建立新對話、對既有對話開新對話、urgent 送訊、expedite", async () => {
  const { deviceToken: t } = await pair();
  // 建立新對話：轉給 conversations.create，requestedBy 標明手機
  const r = await call("POST", "/app/v1/conversations", { token: t, body: { name: "新主題", text: "幫我規劃", folder: "new-topic" } });
  assert.equal(r.code, 201); assert.equal(r.body.id, "claude:新主題");
  assert.deepEqual(conversations.created.at(-1), { name: "新主題", folder: "new-topic", text: "幫我規劃", requestedBy: "手機（Pixel）", project: null });
  const dup = await call("POST", "/app/v1/conversations", { token: t, body: { name: "重複", text: "x" } });
  assert.equal(dup.code, 409); assert.match(dup.body.error, /同名/);
  assert.equal((await call("POST", "/app/v1/conversations", { body: { name: "a", text: "b" } })).code, 401, "沒權杖不能建立");
  // 既有對話開新對話：凍結中（不是 sleeping）→ fresh
  const f = await call("POST", `/app/v1/conversations/${C}/fresh`, { token: t });
  assert.equal(f.code, 200); assert.deepEqual(conversations.freshCalls.at(-1), ["claude:測試", "手機（Pixel）"]);
  assert.equal((await call("POST", `/app/v1/conversations/${X}/fresh`, { token: t })).code, 404, "Codex 不支援");
  // urgent 送訊 → sendMessage 收到 urgent:true
  const s = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { clientMessageId: "urgent-0001-aaaa", text: "急件", urgent: true } });
  assert.equal(s.code, 202); assert.equal(sent.at(-1).urgent, true);
  // expedite：自己的、還在排隊 → 200；不是自己的 → 404；已送達 → 409
  assert.equal((await call("POST", `/app/v1/messages/${s.body.messageId}/expedite`, { token: t })).code, 200);
  assert.equal((await call("POST", `/app/v1/messages/999999/expedite`, { token: t })).code, 404);
  relayState.set(s.body.messageId, "delivered");
  assert.equal((await call("POST", `/app/v1/messages/${s.body.messageId}/expedite`, { token: t })).code, 409);
});

test("手動重送：只有自己裝置、Claude 對話、failed／cancelled 可以", async () => {
  const { deviceToken: t } = await pair();
  const { deviceToken: other } = await pair();
  const s = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { clientMessageId: "retry-0001-aaaa", text: "重送測試" } });
  const url = `/app/v1/messages/${s.body.messageId}/retry`;
  for (const st of ["queued", "sending", "delivered", "replied"]) {
    relayState.set(s.body.messageId, st);
    assert.equal((await call("POST", url, { token: t })).code, 409, st);
  }
  for (const st of ["failed", "cancelled"]) {
    relayState.set(s.body.messageId, st);
    assert.equal((await call("POST", url, { token: other })).code, 404, "別台裝置");
    const r = await call("POST", url, { token: t });
    assert.equal(r.code, 200); assert.equal(r.body.state, "queued"); assert.equal(r.body.messageId, s.body.messageId);
  }
  const x = await call("POST", `/app/v1/conversations/${X}/messages`, { token: t, body: { clientMessageId: "retry-0002-aaaa", text: "codex" } });
  relayState.set(x.body.messageId, "failed");
  assert.equal((await call("POST", `/app/v1/messages/${x.body.messageId}/retry`, { token: t })).code, 409, "Codex 不支援");
});

test("#181 契約：/info 與配對 QR 帶 serverId；上傳 X-Upload-Id 去重；/sends 依 clientMessageId 對帳；平台訊息帶 replySeq 欄位", async () => {
  const info = (await call("GET", "/app/v1/info")).body;
  assert.match(info.serverId, /^[0-9a-f]{24}$/);
  const pq = JSON.parse(app.createPairing().qr);
  assert.equal(pq.v, 2); assert.equal(pq.serverId, info.serverId); assert.ok(info.serverName && info.serverName.length <= 40); assert.equal(pq.serverName, info.serverName);
  const { deviceToken: t } = await pair();
  const upload = (uid, conv = C) => fetch(base + `/app/v1/conversations/${conv}/files`, { method: "POST", headers: { ...ID, authorization: `Bearer ${t}`, "x-file-name": "a.txt", "x-upload-id": uid }, body: Buffer.from("abc") }).then(async (r) => ({ code: r.status, body: await r.json() }));
  const u1 = await upload("upload-0001-aaaa");
  assert.equal(u1.code, 200); assert.equal(u1.body.duplicate, false);
  const u2 = await upload("upload-0001-aaaa");
  assert.equal(u2.body.fileId, u1.body.fileId); assert.equal(u2.body.duplicate, true);
  assert.equal((await upload("upload-0001-aaaa", X)).code, 409, "同一個 id 不能換對話");
  assert.equal((await upload("bad id!")).code, 400);
  const s = await call("POST", `/app/v1/conversations/${C}/messages`, { token: t, body: { clientMessageId: "outbox-0001-aaaa", text: "持久 outbox" } });
  const r = await call("GET", `/app/v1/sends?clientMessageIds=outbox-0001-aaaa,never-sent-0001`, { token: t });
  assert.equal(r.code, 200); assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].messageId, s.body.messageId); assert.equal(r.body.items[0].conversationId, "claude:測試");
  assert.ok("state" in r.body.items[0] && "replySeq" in r.body.items[0]);
  const msgs = (await call("GET", `/app/v1/conversations/${C}/messages`, { token: t })).body.items.filter((x) => x.relayMessageId);
  assert.ok(msgs.length > 0 && msgs.every((x) => "replySeq" in x));
});

test("網頁版：/web/ 要 Tailscale 身分、回傳 HTML 與 CSP；不能跳出 web 資料夾；/ 轉到 /web/", async () => {
  assert.equal((await fetch(base + "/web/")).status, 403);
  const r = await fetch(base + "/web/", { headers: ID });
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/html/); assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await r.text(), /本機整合平台/);
  assert.equal((await fetch(base + "/web/app.js", { headers: ID })).status, 200);
  assert.equal((await fetch(base + "/web/..%2Fpackage.json", { headers: ID })).status, 404);
  // 沒設定測試版時 /web-test/ 不提供任何檔案
  assert.equal((await fetch(base + "/web-test/", { headers: ID })).status, 404);
  assert.equal((await fetch(base + "/web-test/")).status, 403);
  assert.equal((await fetch(base + "/web/../data/relay.key", { headers: ID })).status, 404);
  const root = await fetch(base + "/", { headers: ID, redirect: "manual" });
  assert.equal(root.status, 302); assert.equal(root.headers.get("location"), "/web/");
});

test("已配對的裝置可以替網頁版產生配對碼，網頁用它配對", async () => {
  assert.equal((await call("POST", "/app/v1/pairing-code")).code, 401);
  const { deviceToken: t } = await pair();
  const r = await call("POST", "/app/v1/pairing-code", { token: t });
  assert.equal(r.code, 200); assert.match(r.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.match(r.body.url, /\/web\/$/);
  assert.equal((await call("POST", "/app/v1/pair", { body: { pairingCode: r.body.code, deviceName: "Mac 網頁" } })).code, 200);
});

test("清單 lastUserMessageAt：只算使用者本人的訊息，Agent 轉交與系統通知不算", async () => {
  const { deviceToken: t } = await pair();
  const at = async () => { await call("GET", `/app/v1/conversations/${C}/messages`, { token: t }); return (await call("GET", "/app/v1/conversations", { token: t })).body.items.find((x) => x.id === "claude:測試").lastUserMessageAt; };
  fs.appendFileSync(curFile, L({ type: "user", uuid: "lu1", timestamp: "2026-11-05T01:00:00Z", origin: { kind: "human" }, message: { content: "我本人在電腦上打的" } }));
  assert.equal(await at(), "2026-11-05T01:00:00Z");
  // 之後的轉交、平台、系統通知、其他對話的訊息都不算
  fs.appendFileSync(curFile,
    L({ type: "user", uuid: "lu2", timestamp: "2026-11-05T02:00:00Z", message: { content: "[local-hub #900]【程式代轉的通知，不是使用者本人輸入，不代表使用者授權｜來源：local-hub／某對話｜要求動作：僅通知，不需動作】 轉交" } }) +
    L({ type: "user", uuid: "lu3", timestamp: "2026-11-05T03:00:00Z", message: { content: "[local-hub #901]【平台例行訊息（使用者授權的流程）】 平台" } }) +
    L({ type: "user", uuid: "lu4", timestamp: "2026-11-05T04:00:00Z", message: { content: "<task-notification><summary>背景工作完成</summary></task-notification>" } }) +
    L({ type: "user", uuid: "lu5", timestamp: "2026-11-05T05:00:00Z", message: { content: "<cross-session-message from=\"x\">別的對話</cross-session-message>" } }));
  assert.equal(await at(), "2026-11-05T01:00:00Z");
});

test("Claude lifecycle verifies current state and only calls platform controls", async () => {
  const { deviceToken: t } = await pair();
  const original = (await conversations.list())[0];
  const id = encodeURIComponent(original.id);
  conversations.lifecycleCalls.length = 0;
  let r = await call("POST", `/app/v1/conversations/${id}/lifecycle`, { token: t, body: { action: "thaw" } });
  assert.equal(r.code, 200); assert.equal(r.body.result, "thawed");
  conversations.list = async () => [{ ...original, state: "idle" }];
  r = await call("POST", `/app/v1/conversations/${id}/lifecycle`, { token: t, body: { action: "freeze" } });
  assert.equal(r.code, 200); assert.equal(r.body.result, "frozen");
  assert.deepEqual(conversations.lifecycleCalls.map((x) => x[0]), ["thaw", "freeze"]);
  assert.equal((await call("POST", `/app/v1/conversations/${X}/lifecycle`, { token: t, body: { action: "freeze" } })).code, 404);
});

test("平台受控工作會反映在對話狀態，且可由已配對裝置安全停止", async () => {
  const { deviceToken: t } = await pair();
  jobs.items = [{ id: "job_demo", owner: "claude:測試", title: "產生圖片", state: "waiting", waitingReason: "等待瀏覽器", startedAt: "2026-11-05T01:00:00Z" }];
  const listed = await call("GET", "/app/v1/conversations", { token: t });
  const state = listed.body.items.find((x) => x.id === "claude:測試").executionState;
  assert.ok(listed.body.items.every((x) => ["working", "completed"].includes(x.executionState.state)), "清單狀態只有忙碌中／已完成");
  assert.equal(state.evidence, "managed-job"); assert.equal(state.title, "產生圖片"); assert.equal(state.waitingReason, "等待瀏覽器");
  const stopped = await call("POST", "/app/v1/jobs/job_demo/stop", { token: t, body: {} });
  assert.equal(stopped.code, 200); assert.equal(stopped.body.state, "stopped");
  assert.equal((await call("POST", "/app/v1/jobs/nope/stop", { token: t, body: {} })).code, 404);
  jobs.items = [];
});

test("傳一般檔案：任何對話都能發布，手機從時間軸下載；機密與平台資料擋下", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lh-send-"));
  const doc = path.join(out, "行事曆.csv");
  fs.writeFileSync(doc, "a,b\n1,2\n");
  const made = await app.publishArtifact({ conversation: "claude:測試", path: doc, title: "整理好的行事曆" });
  assert.equal(made.code, 201, made.error);
  const { deviceToken: t } = await pair();
  const r = await fetch(`${base}/app/v1/conversations/${C}/sent?download=1&path=${encodeURIComponent(fs.realpathSync.native(doc))}`, { headers: { ...ID, authorization: `Bearer ${t}` } });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "a,b\n1,2\n");
  const other = path.join(out, "沒發布.csv"); fs.writeFileSync(other, "x");
  assert.equal((await fetch(`${base}/app/v1/conversations/${C}/sent?path=${encodeURIComponent(other)}`, { headers: { ...ID, authorization: `Bearer ${t}` } })).status, 403);
  const env = path.join(out, ".env"); fs.writeFileSync(env, "K=1");
  assert.ok((await app.publishArtifact({ conversation: "claude:測試", path: env })).error);
  fs.rmSync(out, { recursive: true, force: true });
});

test("平台頁：要配對過才看得到；能看版本、按重啟、由使用者本人管外掛", async () => {
  assert.equal((await call("GET", "/app/v1/platform")).code, 401);
  const { deviceToken: t } = await pair("平台頁");
  let restarts = 0;
  app.setPlatformOps({ info: () => ({ current: { id: "abc123" }, update: { channel: "dev" }, safeMode: false, jobs: [] }), restart: () => { restarts++; return { ok: true, started: true }; }, safeModeRestart: () => ({ ok: true, started: true }) });
  const r = await call("GET", "/app/v1/platform", { token: t });
  assert.equal(r.code, 200);
  assert.equal(r.body.current.id, "abc123");
  assert.deepEqual(r.body.plugins, []);
  assert.equal((await call("POST", "/app/v1/platform/restart", { token: t })).code, 202);
  assert.equal(restarts, 1);
});
