#!/usr/bin/env node
// Claude Code 狀態列腳本（settings.json 的 statusLine 指向這裡）。
// Claude Code 每次更新狀態列時會把 JSON 從 stdin 傳進來，其中 rate_limits 是帳號的即時額度
// （來自 API 回應，所有對話共用同一個帳號）。這裡把它寫進 local-hub\data\claude-quota.json，
// 平台的 /app/v1/quota 與狀態頁讀這個檔。只寫檔，不連網、不讀機密。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homePaths } from "../src/paths.mjs";

const OUT = path.join(homePaths().data, "claude-quota.json");

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  let line = "";
  try {
    const j = JSON.parse(raw);
    const rl = j.rate_limits;
    const win = (w) => (w ? { usedPercent: w.used_percentage ?? null, resetsAt: w.resets_at ? new Date(w.resets_at * 1000).toISOString() : null } : null);
    if (rl && (rl.five_hour || rl.seven_day)) {
      const q = { fiveHour: win(rl.five_hour), weekly: win(rl.seven_day), plan: j.subscription_type || null };
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch {}
      const same = prev && JSON.stringify({ ...prev, updatedAt: undefined }) === JSON.stringify({ ...q, updatedAt: undefined });
      // 數字沒變也每分鐘刷新一次 updatedAt，讓平台知道資料是新的
      if (!same || Date.now() - Date.parse(prev.updatedAt || 0) > 60000) {
        const tmp = `${OUT}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...q, updatedAt: new Date().toISOString() }));
        fs.renameSync(tmp, OUT);
      }
      const pct = (w) => (w?.usedPercent == null ? "?" : `${Math.round(w.usedPercent)}%`);
      line = `5h ${pct(q.fiveHour)} · 週 ${pct(q.weekly)}`;
    }
  } catch {}
  process.stdout.write(line);
});
