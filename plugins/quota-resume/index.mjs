// 額度恢復提醒（外掛版）。邏輯與平台內建的 src/app/quota-resume.mjs 相同：
// 追蹤每家「用完 → 恢復」；恢復時，對用完前 12 小時內有動靜、最後一筆看起來沒做完的對話（最多 8 個）送提醒。
// 影子模式（預設）：只把「會提醒誰」寫進 shadow.jsonl；外掛資料夾的 config.json 寫 {"live": true} 才真的送。
import fs from "node:fs";
import path from "node:path";

const api = process.env.HUB_API, token = process.env.HUB_PLUGIN_TOKEN, home = process.env.HUB_PLUGIN_DATA;
const call = async (route, body) => {
  const r = await fetch(`${api}/${route}`, { method: body ? "POST" : "GET", headers: { "x-plugin-token": token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${route} → ${r.status} ${await r.text()}`);
  return r.json();
};
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(home, f), "utf8")); } catch { return d; } };
const write = (f, v) => fs.writeFileSync(path.join(home, f), JSON.stringify(v, null, 2));

const LOOKBACK = 12 * 3600e3, MAX = 8;
const TEXT = "【額度恢復提醒（外掛）】你所在的額度已經恢復。如果你有因額度用完而中斷、還沒做完的事，請接著做；沒有的話只回「無」。已完成的事不要重做。";
const live = read("config.json", {}).live === true;
const state = read("state.json", { since: {} }); state.since ||= {};
const quota = await call("quota");
let convs = null;
for (const provider of ["claude", "codex", "antigravity"]) {
  const ex = quota[provider]?.exhausted;
  if (ex == null) continue; // 查不到就當沒變化
  if (ex && !state.since[provider]) { state.since[provider] = new Date().toISOString(); console.log(`${provider} 額度用完，開始記錄`); continue; }
  if (ex || !state.since[provider]) continue;
  const start = Date.parse(state.since[provider]);
  delete state.since[provider];
  convs ||= (await call("conversations")).items;
  const targets = convs.filter((c) => c.provider === provider && c.lastActivityAt && Date.parse(c.lastActivityAt) >= start - LOOKBACK && c.interrupted).slice(0, MAX).map((c) => c.id);
  console.log(`${provider} 額度恢復，${live ? "提醒" : "（影子）會提醒"} ${targets.length} 個對話：${targets.join("、")}`);
  fs.appendFileSync(path.join(home, "shadow.jsonl"), JSON.stringify({ at: new Date().toISOString(), provider, live, targets }) + "\n");
  if (live) for (const to of targets) await call("send", { to, text: TEXT });
}
write("state.json", state);
