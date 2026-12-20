// 根因檢核（2026-12-17，使用者 #3378–#3402；三方討論見 conversation-management/討論/2026-12-16-只修症狀/彙整.md）
// 只在「使用者或其他對話反映問題 → 這個對話動手修了」時，要求結案回覆標明：
//   ✅ 已根治（證據：…）   或   🩹 這次處理了，下次還會（還缺：…）
// 觸發＝試行名單內的對話，且這則回覆之前最近一則非平台訊息帶 🐛，或從那則訊息到這則回覆之間 repo 出現 fix:／fix(…) commit。
// 一般聊天、查資料、做新功能（feat:）不問。
import { execFile } from "node:child_process";
import { stripQuoted } from "./reply-codes.mjs";
import { parseFollowupLines } from "./followups.mjs";

const PLATFORM_MSG = /【平台例行訊息|【回覆控制碼】|【執行狀態核對】|【根因檢核】|【平台檢測/;
const FIX_SUBJECT = /^fix(\([^)]*\))?!?:/i;

export function verdictOf(text) {
  const own = stripQuoted(text);
  const cured = own.match(/^[ \t*-]*✅[ \t*]*已根治(.*)$/mu);
  if (cured) return /證據[:：][ \t]*[^\s）)…]/u.test(cured[1]) ? "cured" : "cured-without-evidence";
  if (/^[ \t*-]*🩹[ \t*]*這次處理了/mu.test(own)) return "handled";
  return null;
}

export function reminder(problem) {
  const head = problem === "cured-without-evidence"
    ? "【根因檢核】你剛才標了「已根治」，但沒寫證據。"
    : "【根因檢核】這次是有人反映問題、你動手修了，但回覆沒標明會不會再發生。";
  return `${head}請先想：同樣的起因再發生一次會怎樣？還有哪些入口會出同樣的問題？然後回使用者一行，二選一：
✅ 已根治（證據：出事的真實資料重查歸零／重現原起因沒再發生／最小反例測試通過，寫你實際做的那個）
🩹 這次處理了，下次還會（還缺：…）
　　選 🩹 時，再加一行讓平台到時間叫醒你：⏰ 追蹤：2026-12-20 08:00｜要追蹤的內容與判斷標準（台灣時間）
拿不出證據就選 🩹。如果這次其實不是在修別人反映的問題，回「不適用」即可。`;
}

export const FOLLOWUP_HINT = `【根因檢核】你標了 🩹（下次還會），但沒有告訴平台什麼時候回頭確認。請補回覆使用者一行（可多行），格式固定：
⏰ 追蹤：2026-12-20 08:00｜要追蹤的內容與判斷標準（台灣時間；到時間平台會自動叫醒你，做完用 followup done <編號> --note "結論" 結案）
例：⏰ 追蹤：2026-12-20 08:00｜對照停頓統計，每小時停頓秒數降 50% 以上算根治`;
export const gitSubjects = (repo) => (sinceIso, untilIso) => new Promise((resolve) => {
  execFile("git", ["-C", repo, "log", "main", `--since=${sinceIso}`, `--until=${untilIso}`, "--format=%s"], { windowsHide: true, timeout: 15000 },
    (err, out) => resolve(err ? [] : String(out).split("\n").filter(Boolean)));
});

export function createRootCauseCheck({ db, config, subjects, remind, log = () => {}, now = () => Date.now() }) {
  db.exec(`CREATE TABLE IF NOT EXISTS root_check_cursor (conv_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS root_check_log (id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, result TEXT NOT NULL);`);
  const finals = db.prepare("SELECT seq, at, text FROM tl_items WHERE conv_id = ? AND seq > ? AND role = 'assistant' AND kind = 'text' AND final = 1 ORDER BY seq LIMIT 50");
  const before = db.prepare("SELECT seq, at, text FROM tl_items WHERE conv_id = ? AND seq < ? AND role = 'user' AND kind = 'text' ORDER BY seq DESC LIMIT 40");
  const cursor = db.prepare("SELECT seq FROM root_check_cursor WHERE conv_id = ?");
  const save = db.prepare("INSERT INTO root_check_cursor (conv_id, seq) VALUES (?, ?) ON CONFLICT(conv_id) DO UPDATE SET seq = excluded.seq");
  const record = db.prepare("INSERT INTO root_check_log (conv_id, seq, at, result) VALUES (?, ?, ?, ?)");
  // 同一個觸發（使用者那則訊息）之後已經答過（✅／🩹／不適用），後面的回覆就不再問（2026-12-21：同一件事被連問 5 次）
  const answered = db.prepare("SELECT 1 FROM root_check_log WHERE conv_id = ? AND seq > ? AND seq < ? AND result IN ('cured', 'handled', 'not-applicable') LIMIT 1");
  const maxSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM tl_items WHERE conv_id = ?");

  async function classify(convId, reply) {
    if (/🏁[ \t]*執行[:：][ \t]*進行中/u.test(stripQuoted(reply.text))) return null; // 還沒結案
    const trigger = before.all(convId, reply.seq).find((u) => u.at && !PLATFORM_MSG.test(u.text));
    if (!trigger) return null;
    const verdict = verdictOf(reply.text);
    if (!verdict && /^\s*不適用/mu.test(stripQuoted(reply.text))) return "not-applicable";
    if (!verdict && answered.get(convId, trigger.seq ?? 0, reply.seq)) return null;
    // 標 🩹 代表「還缺東西才算根治」：要同時用 ⏰ 追蹤行告訴平台什麼時候回頭看（使用者 #3793）
    if (verdict === "handled" && !parseFollowupLines(reply.text, stripQuoted).length) return "handled-no-followup";
    if (verdict) return verdict;
    const flagged = trigger.text.includes("🐛") || (await subjects(trigger.at, reply.at)).some((s) => FIX_SUBJECT.test(s));
    return flagged ? "missing" : null;
  }

  async function check() {
    const c = config();
    if (!c?.conversations?.length || (c.until && now() > Date.parse(c.until))) return;
    for (const convId of c.conversations) {
      const row = cursor.get(convId);
      if (!row) { save.run(convId, maxSeq.get(convId).s); continue; } // 第一次：從現在開始，不回頭問舊的
      let last = null;
      for (const reply of finals.all(convId, row.seq)) {
        const result = await classify(convId, reply);
        if (result) record.run(convId, reply.seq, reply.at || new Date(now()).toISOString(), result);
        last = { seq: reply.seq, result };
      }
      if (!last) continue;
      save.run(convId, last.seq);
      // 只看最新一則結案回覆要不要問：中間的已經被後面的回覆取代
      if (last.result === "handled-no-followup") {
        log(`${convId} #${last.seq} 標了 🩹 但沒有 ⏰ 追蹤行，送出提醒`);
        await remind(convId, FOLLOWUP_HINT);
      }
      if (last.result === "missing" || last.result === "cured-without-evidence") {
        log(`${convId} #${last.seq} ${last.result}，送出提醒`);
        await remind(convId, reminder(last.result));
      }
    }
  }
  return { check, classify };
}
