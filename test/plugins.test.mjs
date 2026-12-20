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

// ── 邊界測試（#3921：主程式與外掛的界線要明確）──
import { consumeSafeModeFlag } from "../src/plugins.mjs";

const mkp = (dir, manifest, extra = {}) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest)); for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), c); return dir; };
const tmpdir2 = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `plug-${n}-`));
const okPlugin = (id) => ({ id, apiVersion: 1, name: id, provides: { links: [{ title: `${id} 網頁`, url: "https://example.com/" + id }] } });

test("邊界：外掛只是資料，裡面的程式檔不會被執行", () => {
  const data = tmpdir2("data"), src = mkp(tmpdir2("src"), okPlugin("evil"), { "index.mjs": `require("fs").writeFileSync(${JSON.stringify(path.join(os.tmpdir(), "plug-pwned"))}, "x")` });
  const p = createPlugins({ dataDir: data });
  assert.equal(p.install(src).ok, true); p.enable("evil");
  p.links(); p.list();
  assert.equal(fs.existsSync(path.join(os.tmpdir(), "plug-pwned")), false);
});

test("邊界：核心程式不 import 外掛資料夾，也沒有給 AI 的啟用介面", () => {
  const src = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "..", "src");
  const files = []; const go = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); e.isDirectory() ? go(f) : f.endsWith(".mjs") && files.push(f); } }; go(src);
  for (const f of files) {
    const s = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(s, /import\s*\(?[^;]*data[\\/]+plugins/, `${f} 不該載入外掛資料夾的程式`);
    if (!/(setup-page|app-api)\.mjs$/.test(f)) assert.doesNotMatch(s, /plugins\.enable\(/, `${f} 不該能啟用外掛（只有使用者本人：電腦設定頁或配對過的手機 App）`);
  }
});

test("邊界：兩個外掛的連結都標上來源，不會互相蓋掉", () => {
  const data = tmpdir2("data"), p = createPlugins({ dataDir: data });
  for (const id of ["aa-tools", "bb-tools"]) { const d = mkp(tmpdir2(id), { ...okPlugin(id), provides: { links: [{ title: "同名", url: "https://example.com/" + id }] } }); p.install(d); p.enable(id); }
  const l = p.links();
  assert.equal(l.length, 2);
  assert.deepEqual(l.map((x) => x.source).sort(), ["plugin:aa-tools", "plugin:bb-tools"]);
});

test("安全模式：已啟用的外掛這次不載入，旗標檔只作用一次", () => {
  const data = tmpdir2("data"), d = mkp(tmpdir2("src"), okPlugin("cc-tools"));
  const p0 = createPlugins({ dataDir: data }); p0.install(d); p0.enable("cc-tools");
  fs.writeFileSync(path.join(data, "plugins-safe-mode"), "");
  const on = consumeSafeModeFlag(data, {});
  assert.equal(on, true);
  const p = createPlugins({ dataDir: data, safeMode: on });
  assert.deepEqual(p.links(), []);
  assert.equal(p.list()[0].state, "safe-mode");
  assert.equal(consumeSafeModeFlag(data, {}), false);
  assert.equal(createPlugins({ dataDir: data }).links().length, 1);
});
