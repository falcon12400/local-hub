import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installFromGit, codeDirFor, readCurrent, switchTo, backupDatabases, latestStableTag, fetchReleaseApk, isBadVersion, lockCovered } from "../src/versions.mjs";
import crypto from "node:crypto";

test("套件清單只少不多可以共用，多了或版本變了不行", () => {
  const lock = (p) => JSON.stringify({ packages: { "": {}, ...p } });
  const a = { version: "1.0.0" }, b = { version: "2.0.0" };
  assert.ok(lockCovered(lock({ "node_modules/a": a }), lock({ "node_modules/a": a, "node_modules/b": b })));
  assert.ok(!lockCovered(lock({ "node_modules/a": a, "node_modules/c": a }), lock({ "node_modules/a": a })));
  assert.ok(!lockCovered(lock({ "node_modules/a": b }), lock({ "node_modules/a": a })));
});

test("換版備份帶上設定 JSON；備份失敗不留半套", () => {
  const data = tmp("data");
  fs.writeFileSync(path.join(data, "app-config.json"), "{}"); fs.writeFileSync(path.join(data, "relay.key"), "k");
  const b = backupDatabases(data);
  assert.ok(fs.existsSync(path.join(b.dir, "app-config.json")));
  assert.ok(!fs.existsSync(path.join(b.dir, "relay.key")));
  fs.writeFileSync(path.join(data, "bad.sqlite"), "不是資料庫".repeat(200));
  assert.throws(() => backupDatabases(data, { now: new Date(Date.now() + 1000) }));
  assert.equal(fs.readdirSync(path.join(data, "backups")).length, 1);
});

function tmp(name) { return fs.mkdtempSync(path.join(os.tmpdir(), `hub-${name}-`)); }
function repoWith(content) {
  const repo = tmp("repo");
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "t");
  fs.mkdirSync(path.join(repo, "src")); fs.writeFileSync(path.join(repo, "src", "server.mjs"), content);
  fs.writeFileSync(path.join(repo, "package-lock.json"), "{}"); fs.mkdirSync(path.join(repo, "node_modules"));
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
  g("add", "-A"); g("commit", "-q", "-m", "v1");
  return { repo, g };
}

test("從 git 裝一版：程式在 versions/<id>，node_modules 共用開發版；current.json 決定啟動哪一份", () => {
  const { repo } = repoWith("// v1\n");
  const home = tmp("home");
  assert.equal(codeDirFor(home), home); // 沒有 current.json＝照舊跑家目錄
  const v = installFromGit({ home, repo });
  assert.match(fs.readFileSync(path.join(v.dir, "src", "server.mjs"), "utf8"), /v1/);
  assert.ok(fs.existsSync(path.join(v.dir, "node_modules")));
  assert.equal(installFromGit({ home, repo }).reused, true);
  fs.writeFileSync(path.join(home, "current.json"), JSON.stringify({ id: v.id }));
  assert.equal(codeDirFor(home), v.dir);
});

test("Windows 換行轉換（autocrlf）不算相依套件不同", () => {
  const { repo, g } = repoWith("// v1\n");
  g("config", "core.autocrlf", "true");
  fs.writeFileSync(path.join(repo, "package-lock.json"), '{\n  "a": 1\n}\n'); g("commit", "-qam", "lock");
  const v = installFromGit({ home: tmp("home"), repo });
  assert.ok(fs.existsSync(path.join(v.dir, "src", "server.mjs")));
});

test("相依套件不同就不裝，回報原因", () => {
  const { repo, g } = repoWith("// v1\n");
  fs.writeFileSync(path.join(repo, "package-lock.json"), '{"changed":1}'); g("commit", "-qam", "deps");
  fs.writeFileSync(path.join(repo, "package-lock.json"), "{}"); // 開發版工作區的鎖檔和 commit 不同
  assert.throws(() => installFromGit({ home: tmp("home"), repo }), /相依套件/);
});

test("換版：健康就留下；不健康自動退回上一版", async () => {
  const home = tmp("home");
  fs.writeFileSync(path.join(home, "current.json"), JSON.stringify({ id: "aaaaaaa" }));
  let restarts = 0;
  const ok = await switchTo({ home, id: "bbbbbbb", restart: async () => { restarts++; }, healthy: async () => true });
  assert.equal(ok.ok, true); assert.equal(readCurrent(home).id, "bbbbbbb"); assert.equal(readCurrent(home).prev, "aaaaaaa");
  const bad = await switchTo({ home, id: "ccccccc", restart: async () => { restarts++; }, healthy: async () => readCurrent(home).id !== "ccccccc" });
  assert.equal(bad.ok, false); assert.equal(bad.recovered, true); assert.equal(readCurrent(home).id, "bbbbbbb");
  assert.equal(restarts, 3);
  assert.equal(isBadVersion(home, "ccccccc"), true, "退回過的版本要記下來");
  assert.equal(isBadVersion(home, "bbbbbbb"), false);
  // 新舊版都起不來（不是新版的問題）就不記
  await switchTo({ home, id: "ddddddd", restart: async () => {}, healthy: async () => false });
  assert.equal(isBadVersion(home, "ddddddd"), false);
});

test("換版前備份資料庫，只留最近 3 份", () => {
  const data = tmp("data");
  const db = new DatabaseSync(path.join(data, "app.sqlite")); db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)"); db.close();
  for (let i = 0; i < 5; i++) backupDatabases(data, { now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) });
  const dirs = fs.readdirSync(path.join(data, "backups"));
  assert.equal(dirs.length, 3);
  const copy = new DatabaseSync(path.join(data, "backups", dirs.at(-1), "app.sqlite"), { readOnly: true });
  assert.equal(copy.prepare("SELECT x FROM t").get().x, 1); copy.close();
});

test("穩定版：從 origin 抓 tag，取最新的 vX.Y.Z（不看非正式的 tag）", () => {
  const { repo: origin, g } = repoWith("// v1\n");
  g("tag", "v0.5.0"); fs.writeFileSync(path.join(origin, "src", "server.mjs"), "// v2\n"); g("commit", "-qam", "v2"); g("tag", "v0.10.0"); g("tag", "v0.11.0-beta");
  const clone = tmp("clone"); fs.rmSync(clone, { recursive: true }); execFileSync("git", ["clone", "-q", origin, clone]);
  assert.equal(latestStableTag(clone), "v0.10.0");
  fs.mkdirSync(path.join(clone, "node_modules"));
  const v = installFromGit({ home: clone, repo: clone, ref: "v0.10.0" });
  assert.match(fs.readFileSync(path.join(v.dir, "src", "server.mjs"), "utf8"), /v2/);
});

test("穩定版附的 App：比手上新才下載、雜湊對才換上", async () => {
  const { repo, g } = repoWith("// v1\n"); g("remote", "add", "origin", "https://github.com/someone/local-hub.git");
  const apk = Buffer.from("apk-v2"), sha = crypto.createHash("sha256").update(apk).digest("hex");
  let meta = { versionCode: 120, versionName: "0.29.0", sha256: sha }; const urls = [];
  const fake = async (u) => { urls.push(u); if (u.endsWith("release.json")) return { ok: true, json: async () => meta }; return { ok: true, arrayBuffer: async () => apk }; };
  const home = tmp("home");
  assert.equal((await fetchReleaseApk({ home, repo, tag: "v0.6.0", fetchImpl: fake })).ok, true);
  assert.equal(urls[0], "https://github.com/someone/local-hub/releases/download/v0.6.0/release.json");
  assert.equal(fs.readFileSync(path.join(home, "android-app", "dist", "app.apk"), "utf8"), "apk-v2");
  assert.match((await fetchReleaseApk({ home, repo, tag: "v0.6.0", fetchImpl: fake })).skipped, /已經是/);
  meta = { versionCode: 121, versionName: "0.29.1", sha256: "bad" };
  await assert.rejects(fetchReleaseApk({ home, repo, tag: "v0.6.1", fetchImpl: fake }), /雜湊不符/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "android-app", "dist", "release.json"), "utf8")).versionCode, 120);
});
