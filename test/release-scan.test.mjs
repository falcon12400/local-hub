import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { loadExtra, scanApk, checkRelease } from "../scripts/release-scan.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-scan-"));

// 只做測試用的最小 zip（讀取端不驗 CRC）
function zip(entries) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data, method] of entries) {
    const n = Buffer.from(name), body = method === 8 ? zlib.deflateRawSync(data) : data;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8); local.writeUInt32LE(body.length, 18); local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(method, 10); dir.writeUInt32LE(body.length, 20); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(offset, 42);
    parts.push(local, n, body); central.push(dir, n); offset += 30 + n.length + body.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

test("APK 掃描：壓縮過的中文、UTF-16 字串都擋得到", () => {
  const apk = zip([["a.xml", Buffer.from("地址：假名單公司"), 8], ["r.arsc", Buffer.concat([Buffer.from([0]), Buffer.from("假老師", "utf16le")]), 0], ["ok.txt", Buffer.from("hello"), 8]]);
  assert.deepEqual(scanApk(apk, [/假名單公司/, /假老師/, /不存在/]).map((x) => x.split("：")[0]).sort(), ["a.xml", "r.arsc"]);
});

test("個人名單：沒有檔案照舊、讀不懂要失敗", () => {
  const root = tmp();
  assert.deepEqual(loadExtra(root, () => {}), []);
  fs.mkdirSync(path.join(root, "data")); fs.writeFileSync(path.join(root, "data", "release-personal.json"), "[壞掉");
  assert.throws(() => loadExtra(root), /讀不懂/);
});

test("發版把關：舊內容與套件清單變動會被擋", () => {
  const make = () => { const repo = tmp(); const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim(); g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "t"); g("config", "core.autocrlf", "false"); return { repo, g, commit: (files) => { for (const [f, s] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), s); g("add", "-A"); g("commit", "-q", "--allow-empty", "-m", "c"); return g("rev-parse", "HEAD"); } }; };
  const dev = make(), pub = make();
  const old = dev.commit({ "package-lock.json": "{}" });
  const released = dev.commit({ "a.txt": "1" });
  pub.commit({ "package-lock.json": "{}", ".release-source": released + "\n" }); pub.g("tag", "v1.0.0");
  const args = { root: dev.repo, publicRepo: pub.repo };
  assert.equal(checkRelease(args).sha, released);
  assert.throws(() => checkRelease({ ...args, rev: old }), /不包含上一版/);
  assert.equal(checkRelease({ ...args, rev: old, allowNonDescendant: true }).sha, old);
  dev.commit({ "package-lock.json": '{"a":1}' });
  assert.throws(() => checkRelease(args), /package-lock/);
});
