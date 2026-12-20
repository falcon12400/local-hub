// Antigravity 生圖（Nano Banana）額度（2026-11-23 使用者 #145、#146）：/usage 沒有生圖這一組，Google 也不公開剩幾張。
// 從 Antigravity 的對話紀錄推算：
// - generate_image 呼叫（近 5 小時／24 小時／7 天）、失敗的生圖結果；
// - 429 RESOURCE_EXHAUSTED 錯誤裡的 quotaResetTimeStamp（用完後什麼時候恢復）；
// - 估計上限：每次用完時，該 5 小時視窗（恢復時間往前 5 小時）內成功生成的張數＝一筆樣本，存在 data\agy-image-history.json；
//   剩餘 ≈ 樣本中位數 − 目前視窗已成功的張數（目前視窗用 /usage 的 Gemini 5 小時重置時間；沒有就用最近 5 小時）。只讀 Antigravity 的檔案。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOTS = () => (process.env.AGY_HOME ? [process.env.AGY_HOME] : ["antigravity-cli", "antigravity", "antigravity-ide"].map((d) => path.join(os.homedir(), ".gemini", d)));
const WINDOW = 5 * 3600000;
const cache = new Map(); // file → { size, mtime, calls, errors, failures }

export function scanTranscript(text) {
  const calls = [], errors = [], failures = [];
  for (const line of text.split("\n")) {
    if (!line.includes("generate_image") && !line.includes("RESOURCE_EXHAUSTED") && !line.includes("image failed to generate")) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    for (const t of o.tool_calls || []) if (t.name === "generate_image") calls.push(o.created_at);
    const c = String(o.content || "");
    if (/image failed to generate/.test(c)) failures.push(o.created_at);
    if (/RESOURCE_EXHAUSTED/.test(c) && /image/i.test(c)) {
      const reset = (c.match(/"quotaResetTimeStamp":\s*"([^"]+)"/) || [])[1] || null;
      const model = (c.match(/"model":\s*"([^"]+)"/) || [])[1] || null;
      if (reset) errors.push({ at: o.created_at, resetsAt: reset, model });
    }
  }
  return { calls, errors, failures };
}

function collect(now) {
  const calls = [], errors = [], failures = [];
  for (const root of ROOTS()) {
    let dirs = []; try { dirs = fs.readdirSync(path.join(root, "brain")); } catch { continue; }
    for (const d of dirs) {
      const f = path.join(root, "brain", d, ".system_generated", "logs", "transcript.jsonl");
      let st; try { st = fs.statSync(f); } catch { continue; }
      if (now - st.mtimeMs > 8 * 86400000) continue;
      let c = cache.get(f);
      if (!c || c.size !== st.size || c.mtime !== st.mtimeMs) {
        let r = { calls: [], errors: [], failures: [] };
        try { r = scanTranscript(fs.readFileSync(f, "utf8")); } catch {}
        c = { size: st.size, mtime: st.mtimeMs, ...r };
        cache.set(f, c);
      }
      calls.push(...c.calls); errors.push(...c.errors); failures.push(...c.failures);
    }
  }
  return { calls: calls.sort(), errors: errors.sort((a, b) => a.at.localeCompare(b.at)), failures: failures.sort() };
}

// [start, end) 內成功的張數＝呼叫數－失敗數
const successes = (d, start, end) => {
  const n = (arr) => arr.filter((t) => { const x = Date.parse(t); return x >= start && x < end; }).length;
  return Math.max(0, n(d.calls) - n(d.failures));
};

export function agyImageUsage({ now = Date.now(), windowEnd = null, historyFile = null } = {}) {
  const d = collect(now);
  // 樣本：每次用完（以恢復時間區分），那個視窗內成功了幾張
  let hist = [];
  if (historyFile) { try { hist = JSON.parse(fs.readFileSync(historyFile, "utf8")).samples || []; } catch {} }
  const known = new Set(hist.map((h) => h.resetsAt));
  let changed = false;
  for (const e of d.errors) {
    if (known.has(e.resetsAt)) continue;
    const end = Date.parse(e.resetsAt);
    hist.push({ resetsAt: e.resetsAt, exhaustedAt: e.at, used: successes(d, end - WINDOW, end), model: e.model });
    known.add(e.resetsAt); changed = true;
  }
  if (changed && historyFile) { try { fs.writeFileSync(historyFile, JSON.stringify({ samples: hist.slice(-50) }, null, 2)); } catch {} }
  const sorted = hist.map((h) => h.used).filter((n) => n > 0).sort((a, b) => a - b);
  const capacity = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;

  const within = (h) => d.calls.filter((t) => now - Date.parse(t) < h * 3600000).length;
  const lastErr = d.errors.at(-1) || null;
  const exhausted = lastErr?.resetsAt && Date.parse(lastErr.resetsAt) > now ? lastErr : null;
  // 目前視窗：用完中就是那個視窗；否則用 Gemini 5 小時的重置時間；都沒有就用最近 5 小時
  const end = exhausted ? Date.parse(exhausted.resetsAt) : windowEnd && Date.parse(windowEnd) > now ? Date.parse(windowEnd) : null;
  const usedNow = end ? successes(d, end - WINDOW, now + 1) : successes(d, now - WINDOW, now + 1);
  const remaining = exhausted ? 0 : capacity != null ? Math.max(0, capacity - usedNow) : null;
  return {
    last5h: within(5), last24h: within(24), last7d: within(168), lastAt: d.calls.at(-1) || null,
    exhausted, lastExhausted: lastErr,
    estimate: { capacity, samples: sorted.length, usedInWindow: usedNow, remaining, windowEndsAt: end ? new Date(end).toISOString() : null },
  };
}
