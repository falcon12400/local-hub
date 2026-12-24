import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppApi } from "../src/app/app-api.mjs";

process.env.LOCAL_HUB_TEST = "1"; // 不啟動平台的定時器，測試才會自己結束
const make = (dataDir) => createAppApi({ dataDir, apiV1: {}, conversations: { list: () => [] }, convState: () => ({}) });

test("app-config.json 讀壞時不覆蓋原檔，並保留上一份可用的內容", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cfg-"));
  const file = path.join(dataDir, "app-config.json");
  fs.writeFileSync(file, JSON.stringify({ serverId: "abc", allowedLogins: ["x@example.com"] }));
  make(dataDir);
  const broken = '{ "serverId": "abc", }';
  fs.writeFileSync(file, broken);
  make(dataDir);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.good`, "utf8")).serverId, "abc");
});

test("沒有備份又讀壞時也不寫回", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cfg-"));
  const file = path.join(dataDir, "app-config.json");
  fs.writeFileSync(file, "{ nope");
  make(dataDir);
  assert.equal(fs.readFileSync(file, "utf8"), "{ nope");
});
