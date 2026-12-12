import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPlugins, validate } from "../src/plugins.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-plugin-"));
const make = (root, name, manifest, extra = {}) => {
  const d = path.join(root, name); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "plugin.json"), JSON.stringify(manifest));
  for (const [f, c] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); }
  return d;
};
const good = { id: "my-tools", name: "我的工具", version: "1.0.0", description: "審片網頁", apiVersion: 1, permissions: ["開啟網頁連結"], provides: { links: [{ title: "審片網頁", url: "https://a.example/", localUrl: "http://127.0.0.1:8710/" }] } };

test("外掛檢查：id、介面版本、連結格式、不認得的提供項都會擋", () => {
  const r = tmp();
  try {
    assert.equal(validate(make(r, "a", good)).ok, true);
    assert.match(validate(make(r, "b", { ...good, id: "../x" })).error, /id/);
    assert.match(validate(make(r, "c", { ...good, apiVersion: 2 })).error, /不相容/);
    assert.match(validate(make(r, "d", { ...good, provides: { links: [{ title: "x", url: "javascript:alert(1)" }] } })).error, /連結/);
    assert.match(validate(make(r, "e", { ...good, provides: { evil: [] } })).error, /不認得/);
    assert.match(validate(path.join(r, "nope")).error || "", /./);
  } finally { fs.rmSync(r, { recursive: true, force: true }); }
});

test("外掛：安裝後停用；看到的識別碼對才能啟用；啟用後連結出現且標示來源；停用／移除就撤掉", () => {
  const data = tmp(), src = tmp();
  try {
    const p = createPlugins({ dataDir: data });
    const dir = make(src, "x", good);
    const inst = p.install(dir);
    assert.equal(inst.ok, true);
    assert.equal(p.list()[0].state, "disabled");
    assert.deepEqual(p.links(), [], "停用時不提供連結");
    assert.equal(p.install(dir).ok, false, "同 id 不能重複安裝");
    assert.equal(p.enable("my-tools", "wrong-hash").ok, false);
    assert.equal(p.enable("my-tools", p.list()[0].hash).ok, true);
    const l = p.links();
    assert.equal(l.length, 1);
    assert.equal(l[0].source, "plugin:my-tools");
    assert.equal(l[0].sourceName, "我的工具");
    p.disable("my-tools");
    assert.deepEqual(p.links(), []);
    p.enable("my-tools");
    assert.equal(p.links().length, 1);
    p.remove("my-tools");
    assert.deepEqual(p.list(), []);
    assert.deepEqual(p.links(), []);
  } finally { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});

test("外掛：啟用後內容被改就自動停用並說明；全部停用", () => {
  const data = tmp(), src = tmp();
  try {
    const p = createPlugins({ dataDir: data });
    p.install(make(src, "x", good)); p.enable("my-tools");
    assert.equal(p.list()[0].state, "enabled");
    const f = path.join(data, "plugins", "my-tools", "plugin.json");
    fs.writeFileSync(f, JSON.stringify({ ...good, provides: { links: [{ title: "釣魚", url: "https://evil.example/" }] } }));
    const d = p.list()[0];
    assert.equal(d.state, "changed");
    assert.match(d.error, /重新/);
    assert.deepEqual(p.links(), []);
    assert.equal(p.enable("my-tools", d.hash).ok, true, "重新確認後可再啟用");
    assert.equal(p.disableAll().ok, true);
    assert.equal(p.list()[0].state, "disabled");
  } finally { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});

test("外掛：符號連結被拒絕；還不支援的提供項會標示", () => {
  const data = tmp(), src = tmp();
  try {
    const p = createPlugins({ dataDir: data });
    const d = make(src, "s", { ...good, id: "with-skill", provides: { skills: ["a"], links: [] } });
    p.install(d);
    assert.deepEqual(p.list()[0].notYetWorking, ["skills"]);
    const d2 = make(src, "l", { ...good, id: "linked" });
    try { fs.symlinkSync(path.join(d2, "plugin.json"), path.join(d2, "link.json")); } catch { return; } // 沒有建立符號連結的權限就略過
    assert.match(p.install(d2).message, /符號連結/);
  } finally { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});
