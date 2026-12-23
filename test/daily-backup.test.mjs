import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runBackup, decrypt, encrypt, DEFAULTS } from "../src/backup/daily-backup.mjs";

test("每日備份：快照、加密、可解密還原且筆數相同；只留 keep 份（#185）", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-data-")), dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-out-"));
  const db = new DatabaseSync(path.join(dataDir, "app.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE tl_items (id INTEGER PRIMARY KEY, text TEXT);");
  for (let i = 0; i < 50; i++) db.prepare("INSERT INTO tl_items (text) VALUES (?)").run(`訊息 ${i}`);
  process.env.LOCAL_HUB_BACKUP_PASSWORD = "test-pw";
  const cfg = { ...DEFAULTS, dir, keep: 2, keysFile: path.join(dataDir, "none.env"), files: ["app.sqlite"] };
  let last;
  for (let d = 1; d <= 3; d++) { last = await runBackup({ dataDir, cfg, now: new Date(`2026-12-0${d}T10:00:00Z`) }); assert.equal(last.ok, true, last.error); }
  db.close();
  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(left, ["20261202-1800-app.sqlite.gz.enc", "20261203-1800-app.sqlite.gz.enc"]);
  assert.equal(last.files[0].rows, 50);
  const enc = fs.readFileSync(path.join(dir, left[1]));
  assert.ok(!enc.includes(Buffer.from("訊息 1")), "內容已加密");
  const out = path.join(dataDir, "restored.sqlite"); fs.writeFileSync(out, decrypt(enc, "test-pw"));
  const r = new DatabaseSync(out, { readOnly: true }); assert.equal(r.prepare("SELECT COUNT(*) n FROM tl_items").get().n, 50); r.close();
  assert.throws(() => decrypt(enc, "wrong"));
  assert.equal(decrypt(encrypt(Buffer.from("x"), "p"), "p").toString(), "x");
  delete process.env.LOCAL_HUB_BACKUP_PASSWORD;
});

test("沒有密碼就不備份、回清楚的錯誤", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-data-"));
  const r = await runBackup({ dataDir, cfg: { ...DEFAULTS, dir: dataDir, keysFile: path.join(dataDir, "none.env") } });
  assert.equal(r.ok, false); assert.match(r.error, /LOCAL_HUB_BACKUP_PASSWORD/);
});
