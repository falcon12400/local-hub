#!/usr/bin/env node
// desktop-gateway 管理 CLI：
//   node cli.mjs init-keys          產生 data\keys.json（claude、codex 各一把；已存在就不覆蓋）
//   node cli.mjs keys               顯示金鑰名稱（不顯示內容）；加 --show <名稱> 顯示該把金鑰
//   node cli.mjs revoke <名稱>      撤銷一把金鑰
//   node cli.mjs stop | resume      急停 / 解除急停（建立或刪除 data\STOP）
//   node cli.mjs status             急停狀態、金鑰名稱、最近 10 筆紀錄
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./src/gate.mjs";

fs.mkdirSync(dataDir, { recursive: true });
const keysFile = path.join(dataDir, "keys.json"), stopFile = path.join(dataDir, "STOP"), auditFile = path.join(dataDir, "audit.jsonl");
const readKeys = () => { try { return JSON.parse(fs.readFileSync(keysFile, "utf8")); } catch { return {}; } };
const writeKeys = (k) => fs.writeFileSync(keysFile, JSON.stringify(k, null, 2));
const [cmd, a1, a2] = process.argv.slice(2);

if (cmd === "init-keys") {
  const k = readKeys(); let added = [];
  for (const n of ["claude", "codex"]) if (!k[n]) { k[n] = crypto.randomBytes(24).toString("hex"); added.push(n); }
  writeKeys(k); console.log(added.length ? `已產生金鑰：${added.join("、")}（存於 ${keysFile}）` : "金鑰都已存在，沒有變更");
} else if (cmd === "add-key") {
  if (!/^[a-z0-9-]{2,30}$/.test(a1 || "")) { console.log("用法：add-key <名稱，小寫英數與 ->"); process.exit(1); }
  const k = readKeys(); if (k[a1]) { console.log("已存在"); process.exit(1); }
  k[a1] = crypto.randomBytes(24).toString("hex"); writeKeys(k); console.log(`已產生金鑰：${a1}`);
} else if (cmd === "keys") {
  const k = readKeys();
  if (a1 === "--show") console.log(k[a2] || "沒有這把金鑰"); else console.log(Object.keys(k).join("、") || "（沒有金鑰，先執行 init-keys）");
} else if (cmd === "revoke") {
  const k = readKeys(); if (!k[a1]) { console.log("沒有這把金鑰"); process.exit(1); }
  delete k[a1]; writeKeys(k); console.log(`已撤銷：${a1}（使用這把金鑰的 AI 之後所有動作都會被拒絕）`);
} else if (cmd === "stop") {
  fs.writeFileSync(stopFile, `急停於 ${new Date().toISOString()}\n`); console.log("已急停：所有 AI 的電腦操作都會被拒絕。解除：node cli.mjs resume");
} else if (cmd === "resume") {
  try { fs.unlinkSync(stopFile); console.log("已解除急停"); } catch { console.log("原本就沒有急停"); }
} else if (cmd === "status") {
  console.log(`急停：${fs.existsSync(stopFile) ? "是" : "否"}`);
  console.log(`金鑰：${Object.keys(readKeys()).join("、") || "（無）"}`);
  try { const lines = fs.readFileSync(auditFile, "utf8").trim().split("\n").slice(-10); console.log("最近紀錄："); for (const l of lines) { const e = JSON.parse(l); console.log(`  ${e.at} ${e.caller} ${e.tool} ${e.decision}${e.reason ? `（${e.reason}）` : ""}${e.window ? ` ${e.window.process} ${e.window.title}` : ""}`); } } catch { console.log("最近紀錄：（無）"); }
} else {
  console.log("用法：init-keys | add-key <名稱> | keys [--show <名稱>] | revoke <名稱> | stop | resume | status");
}
