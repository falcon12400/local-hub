import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProjects } from "../src/app/projects.mjs";

test("對話可加入專案、換主對話，重新匯入 projects.json 不會蓋掉（使用者 #4186）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-"));
  const write = (convs) => fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ projects: [{ id: "p1", name: "甲專案", conversations: convs }] }));
  write(["claude:主", "codex:x"]);
  const p = createProjects({ dataDir: dir });
  let r = p.updateMembers("甲專案", { add: ["claude:子1", "agy:abc"] });
  assert.equal(r.code, 200); assert.deepEqual(r.project.conversations, ["claude:主", "codex:x", "claude:子1", "agy:abc"]);
  r = p.updateMembers("p1", { lead: "claude:子1" });
  assert.equal(r.project.lead, "claude:子1");
  write(["claude:主", "codex:x"]); // 模擬從文件重新匯入
  fs.utimesSync(path.join(dir, "projects.json"), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(p.find("p1").conversations, ["claude:子1", "claude:主", "codex:x", "agy:abc"]);
  r = p.updateMembers("p1", { remove: ["claude:子1"] });
  assert.equal(r.project.lead, "claude:主");
  assert.equal(p.updateMembers("沒有", { add: ["claude:a"] }).code, 404);
  assert.equal(p.updateMembers("p1", { add: ["亂寫"] }).code, 400);
});

test("平台上建立的專案存在 project-members.json，重新匯入不會消失（使用者 #4213）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-"));
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ projects: [{ id: "p1", name: "舊專案", conversations: [] }] }));
  const p = createProjects({ dataDir: dir });
  const r = p.createProject({ name: "新專案", folders: ["D:\\x"], files: ["D:\\x\\README.md"] });
  assert.equal(r.code, 201);
  assert.equal(p.createProject({ name: "新專案" }).code, 409);
  assert.equal(p.updateMembers("新專案", { add: ["codex:t1"], lead: "claude:新專案" }).project.lead, "claude:新專案");
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ projects: [{ id: "p1", name: "舊專案", conversations: [] }] }));
  fs.utimesSync(path.join(dir, "projects.json"), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(p.resolve("新專案").conversations, ["claude:新專案", "codex:t1"]);
  assert.deepEqual(p.resolve("新專案").folders, ["D:\\x"]);
});

test("codexCreateThread：thread/start 指定資料夾並取名", async () => {
  const { codexCreateThread } = await import("../src/codex/adapter.mjs");
  const calls = [];
  const open = () => ({ call: async (m, p) => { calls.push([m, p]); return m === "thread/start" ? { result: { thread: { id: "t-123" } } } : { result: {} }; }, close: async () => {} });
  const r = await codexCreateThread({ cwd: "D:\\p", name: "p-Codex" }, { open });
  assert.deepEqual(r, { ok: true, threadId: "t-123" });
  assert.deepEqual(calls, [["thread/start", { cwd: "D:\\p" }], ["thread/name/set", { threadId: "t-123", name: "p-Codex" }]]);
});

test("全新安裝（沒有 projects.json）也能建立並讀到專案", async () => {
  const [fs, os, path, { createProjects }] = await Promise.all([import("node:fs"), import("node:os"), import("node:path"), import("../src/app/projects.mjs")]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-proj-new-"));
  const p = createProjects({ dataDir });
  assert.deepEqual(p.load(), []);
  const r = p.createProject({ name: "第一個專案" });
  assert.equal(r.code, 201); assert.equal(r.project.name, "第一個專案");
  assert.equal(createProjects({ dataDir }).load().length, 1);
});
