import assert from "node:assert/strict";
import test from "node:test";
import "../web/conversation-links.js";

test("conversation links accept only encoded local-hub conversation identifiers", () => {
  assert.equal(globalThis.LocalHubConversationLinks.idFromUrl("local-hub://conversation/claude%3A%E6%9C%AC%E6%A9%9F%E6%95%B4%E5%90%88%E5%B9%B3%E5%8F%B0"), "claude:本機整合平台");
  assert.equal(globalThis.LocalHubConversationLinks.idFromUrl("local-hub://conversation/codex%3A01abc-def"), "codex:01abc-def");
});

test("conversation links reject external URLs, unsupported routes, and path-like ids", () => {
  const links = globalThis.LocalHubConversationLinks;
  assert.equal(links.idFromUrl("https://example.com/conversation/claude%3Ax"), null);
  assert.equal(links.idFromUrl("local-hub://settings/claude%3Ax"), null);
  assert.equal(links.idFromUrl("local-hub://conversation/file%3AC%253A%252Fsecret"), null);
  assert.equal(links.idFromUrl("local-hub://conversation/claude%3A..%252Fsecret"), null);
});

test("conversation link history only records actual cross-conversation jumps", () => {
  const links = globalThis.LocalHubConversationLinks;
  assert.deepEqual(links.pushHistory([], null, "claude:target"), []);
  assert.deepEqual(links.pushHistory([], "claude:source", "codex:target"), ["claude:source"]);
  assert.deepEqual(links.pushHistory(["claude:source"], "codex:target", "codex:target"), ["claude:source"]);
  assert.deepEqual(links.pushHistory(Array.from({ length: 20 }, (_, index) => `claude:${index}`), "claude:20", "agy:target"), Array.from({ length: 20 }, (_, index) => `claude:${index + 1}`));
});

test("連結寫成 sessionId／jobId 的 Claude 對話換成名稱；認不得的與其他連結不動", async () => {
  const { fixClaudeLinks } = await import("../src/app/app-api.mjs");
  const { strictEqual } = await import("node:assert/strict");
  const convs = { "MyPC 對話管理": { sessionId: "3ac686fa-b5ee-4e48-9c9d-99672e438538", jobId: "9d062ba0", sessionHistory: ["9d062ba0-f77b-4633-bf35-fa17dae96503"] } };
  const want = `[前往](local-hub://conversation/${encodeURIComponent("claude:MyPC 對話管理")})`;
  for (const id of ["9d062ba0-f77b-4633-bf35-fa17dae96503", "3ac686fa-b5ee-4e48-9c9d-99672e438538", "9d062ba0"]) strictEqual(fixClaudeLinks(`[前往](local-hub://conversation/claude%3A${id})`, convs), want);
  for (const keep of ["local-hub://conversation/claude%3A00000000-0000-4000-8000-000000000000", "local-hub://conversation/codex%3A9d062ba0-f77b-4633-bf35-fa17dae96503"]) strictEqual(fixClaudeLinks(keep, convs), keep);
});

test("codex exec 回合會被排除", async () => {
  const { isExecRollout } = await import("../src/app/app-api.mjs");
  const { strictEqual } = await import("node:assert/strict");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-exec-"));
  for (const [source, want] of [["exec", true], ["vscode", false]]) {
    const f = path.join(dir, `${source}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: "session_meta", payload: { source } }) + "\n");
    strictEqual(isExecRollout(f), want);
  }
});

test("固定編號：新舊名稱、顯示名稱、少空格都認得；改指向後舊編號與舊名跟著走", async () => {
  const { createConvIds } = await import("../src/conv-ids.mjs");
  const assert = await import("node:assert/strict");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-hub-ids-"));
  const tid = "01a200a4-8a60-7300-97b1-ab2baa6bb682", tid2 = "01a253d7-5e76-7341-af7c-f35f19996f9c";
  fs.writeFileSync(path.join(dir, "conversations.json"), JSON.stringify({ conversations: { "MyPC 對話管理": {} } }));
  fs.writeFileSync(path.join(dir, "session_index.jsonl"), [{ id: tid, thread_name: "舊名" }, { id: tid, thread_name: "新名" }].map((x) => JSON.stringify(x)).join("\n"));
  fs.writeFileSync(path.join(dir, "conversation-aliases.json"), JSON.stringify({ aliases: { "claude:MyPC 對話管理": { displayName: "對話總管" } } }));
  const ids = createConvIds({ dataDir: dir, codexHome: dir, agyList: () => [] });
  const claude = "claude:MyPC 對話管理", codex = `codex:${tid}`;
  const hub = ids.idOf(codex);
  assert.match(hub, /^hub:[0-9a-f]{8}$/);
  assert.equal(ids.idOf(codex), hub, "編號不變");
  for (const ref of [hub, hub.slice(4), "claude:舊名", "claude:新名", codex]) assert.equal(ids.resolve(ref), codex, ref);
  for (const ref of ["claude:MyPC對話管理", "claude:對話總管"]) assert.equal(ids.resolve(ref), claude, ref);
  assert.equal(ids.resolve("claude:沒有這個"), null);
  assert.equal(ids.relink(hub, `codex:${tid2}`).ok, true);
  for (const ref of [hub, codex, "claude:舊名"]) assert.equal(ids.resolve(ref), `codex:${tid2}`, ref);
});
