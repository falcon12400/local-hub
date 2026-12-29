// 額度恢復後叫醒被中斷的對話（2026-12-18 使用者 #3758、#3759）：
// 平台知道各家何時用完、何時恢復，但以前只告訴「發問者別等」，沒人叫「被額度打斷的對話」接著做。
// 做法：每家（Claude／Codex／Antigravity）追蹤「用完」→「恢復」的轉換；恢復時，對「用完前後有動靜、而且最後一筆看起來沒做完」的對話
// 送一則平台例行訊息請它接著做（沒有就回「無」）。最後一筆是「🏁 執行：已完成／需要使用者處理」的不打擾。
import fs from "node:fs";

export function looksInterrupted(db, convId) {
  let r;
  try { r = db.prepare("SELECT role, kind, text FROM tl_items WHERE conv_id = ? AND id NOT LIKE 'qn:%' AND id NOT LIKE 'ask:%' ORDER BY seq DESC LIMIT 1").get(convId); } catch { return false; }
  if (!r) return false;
  if (r.role === "user") return true; // 使用者最後一句沒人回
  if (r.kind !== "text") return true; // 停在工具呼叫／工具結果＝做到一半被切斷
  return /🏁\s*執行[：:]\s*進行中/.test(String(r.text || ""));
}

// exhaustedFor 回 true／{ resetsAt }＝用完、false＝沒用完、丟例外＝讀不準（當沒變化）。
// 還沒到預計恢復時間就讀到「沒用完」時，要持續 earlyConfirmMs 才採信，避免一次讀錯就把對話叫起來再撞一次（2026-12-25 使用者 #5170）。
export function createQuotaResume({ db, stateFile, exhaustedFor, tell, log = () => {}, now = () => Date.now(), lookbackMs = 12 * 3600e3, max = 8, minIntervalMs = 90_000, earlyConfirmMs = 11 * 60_000 }) {
  let lastRun = 0;
  const load = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { since: {} }; } };
  const save = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s)); } catch {} };
  return {
    async check(all = []) {
      if (now() - lastRun < minIntervalMs) return [];
      lastRun = now();
      const state = load(); state.since ||= {}; state.until ||= {}; state.clear ||= {};
      const sent = [];
      for (const provider of ["claude", "codex", "antigravity"]) {
        let ex;
        try { ex = await exhaustedFor(provider); } catch { continue; } // 查不到就當沒變化
        if (ex) {
          const first = !state.since[provider];
          if (first) state.since[provider] = new Date(now()).toISOString();
          if (ex.resetsAt) state.until[provider] = ex.resetsAt;
          delete state.clear[provider]; save(state);
          if (first) log(`[額度] ${provider} 額度用完，開始記錄`);
          continue;
        }
        if (!state.since[provider]) continue;
        if (Date.parse(state.until[provider] || "") > now()) {
          if (!state.clear[provider]) { state.clear[provider] = new Date(now()).toISOString(); save(state); continue; }
          if (now() - Date.parse(state.clear[provider]) < earlyConfirmMs) continue;
        }
        delete state.until[provider]; delete state.clear[provider];
        const start = Date.parse(state.since[provider]);
        delete state.since[provider]; save(state);
        const targets = all.filter((c) => c.provider === provider && c.lastActivityAt && Date.parse(c.lastActivityAt) >= start - lookbackMs && looksInterrupted(db, c.id)).slice(0, max);
        log(`[額度] ${provider} 額度恢復，提醒 ${targets.length} 個可能被中斷的對話：${targets.map((c) => c.id).join("、")}`);
        for (const c of targets) {
          tell(c.id, "【平台例行：額度已恢復】你所在的額度已經恢復。如果你有因額度用完而中斷、還沒做完的事，請接著做；沒有的話只回「無」。已完成的事不要重做。");
          sent.push(c.id);
        }
      }
      return sent;
    },
  };
}
