#!/usr/bin/env node
// Claude Code Stop 掛勾（2026-12-04 使用者 #1481）：每個 Claude 回合結束時通知平台立刻掃描，取代等輪詢。
// 絕不能拖慢或擋住 Claude：最多等 1.5 秒、任何錯誤都靜默、永遠以 0 結束。平台沒開也沒關係（輪詢會補上）。
import fs from "node:fs";
import path from "node:path";
import { homePaths } from "../src/paths.mjs";
const root = path.resolve(import.meta.dirname, "..");
let session = "";
try { session = String(JSON.parse(fs.readFileSync(0, "utf8") || "{}").session_id || "").slice(0, 80); } catch {}
try {
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
  await fetch("http://127.0.0.1:8702/api/hook/claude-stop", {
    method: "POST", signal: AbortSignal.timeout(1500),
    headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key },
    body: JSON.stringify({ sessionId: session }),
  });
} catch {}
process.exit(0);
