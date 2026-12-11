// 專案記憶與共用記憶（2026-11-24 使用者）。
// - 檔案：<root>\共用.md（所有 Claude 對話）、<root>\專案\<專案名>.md（每個專案一份）、<root>\變更紀錄.md、<root>\.history\（舊版備份）。
//   root 預設 C:\Dev\shared-notes\記憶，可用 app-config 的 memory.root 改。
// - 載入：平台把內容「產生」成 CLAUDE.md（不用 @import：背景對話遇到外部匯入的確認畫面會卡住）：
//   共用 → <CLAUDE_CONFIG_DIR>\CLAUDE.md；專案 → 這個專案每個 Claude 對話的工作資料夾\CLAUDE.md。
//   只覆寫平台自己產生的 CLAUDE.md（開頭有標記）；別人寫的不碰。Claude Code 在開對話（含 /clear、叫醒開新對話）時讀 CLAUDE.md。
// - 自動整理（C，2026-11-24 使用者 改成「訊號」）：各對話自己判斷，回覆最後寫「📝 記憶：…」或「📝 共用記憶：…」；
//   平台巡檢只找這些標記（不花額度），有標記才呼叫模型把它們合併進記憶檔。對話不在任何專案時，用對話名稱當專案。
//   舊做法（定期讀整段對話整理）保留成 mode:"scan"，以及手動 POST /api/app/memory/consolidate/<專案>。
// - （舊）定期整理：專案有新的對話文字、閒置 idleMinutes 以上、距離上次整理 minHours 以上 → 用 claude -p（預設 haiku、不給工具、不存 session）
//   讀「目前的專案記憶＋新增的對話文字」，回傳更新後的整份記憶（JSON）。一次只整理一個專案。失敗下次再試。
// - 對話也可以直接編輯專案記憶檔；平台每次巡檢發現檔案變了就重新產生 CLAUDE.md。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";

import { checkReply, missingPolicy, reminderText, renderRules, askReminderText, parseCodes } from "./reply-codes.mjs";
import { findClaude, sharedDir } from "../platform.mjs";
const MARK = "<!-- local-hub:generated-memory -->";
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 60);
const readText = (f) => { try { return fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""); } catch { return null; } };
const writeAtomic = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, s); fs.renameSync(t, f); };

// 2026-11-24 使用者：每則回覆都必須有旗標（沒有要記的也寫「📝 記憶：無」）；平台發現某則回覆沒有旗標，就請它補上並提醒之後每則都要（remind）。
export function createMemory({ dataDir, projects, timeline, convState, config, log = () => {}, runModel = null, remind = null, hasOpenQuestion = () => true }) {
  const cfg = () => {
    const c = config().memory || {};
    return {
      enabled: c.enabled !== false,
      root: c.root || path.join(sharedDir(), "記憶"),
      claudeHome: c.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
      model: c.model || "haiku",
      idleMinutes: c.idleMinutes ?? 30,
      minHours: c.minHours ?? 6,
      minNewItems: c.minNewItems ?? 4,
      activeDays: c.activeDays ?? 7,
      maxChars: c.maxChars ?? 30000,
      maxBullets: c.maxBullets ?? 40,
      mode: c.mode || "signal",
      enforce: c.enforce !== false,
      remindHours: c.remindHours ?? 6,
      tidyDays: c.tidyDays ?? 7,         // 有變動的記憶檔，最多隔幾天整體整理一次
      tidyAtRatio: c.tidyAtRatio ?? 0.8, // 條數超過上限的這個比例就立刻整理
    };
  };
  const stateFile = path.join(dataDir, "memory-state.json");
  const loadState = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { projects: {}, rendered: {} }; } };
  const saveState = (s) => writeAtomic(stateFile, JSON.stringify(s, null, 2));
  const sharedFile = () => path.join(cfg().root, "共用.md");
  const projectFile = (p) => path.join(cfg().root, "專案", `${safeName(p.name || p.id)}.md`);

  function ensureFiles() {
    const c = cfg();
    fs.mkdirSync(path.join(c.root, "專案"), { recursive: true });
    const readme = path.join(c.root, "README.md");
    if (!fs.existsSync(readme)) writeAtomic(readme, `# 記憶（local-hub 管理）

- \`共用.md\`：所有 Claude 對話都適用的事（使用者偏好、跨對話規則）。平台把它產生成 Claude 的使用者 CLAUDE.md，每個 Claude 對話開工時自動載入。
- \`專案\\<專案名>.md\`：只屬於某個專案的事（合作夥伴與分工、重要決定、限制）。平台把它產生成該專案 Claude 對話工作資料夾的 CLAUDE.md。
- 對話可以直接編輯這些檔（條列、每條附日期 YYYY-MM-DD）；平台也會定期從對話紀錄自動整理專案記憶（變更記在 \`變更紀錄.md\`，舊版在 \`.history\`）。
- 不要寫密碼、權杖、金鑰等機密。
`);
    if (!fs.existsSync(sharedFile())) writeAtomic(sharedFile(), `# 共用記憶（所有 Claude 對話）

- 回覆用使用者的語言，先講結論、簡短。
- 系統層動作（排程、設定）先問使用者。
- 聯絡其他對話經平台傳訊（local-hub send）。
`);
  }

  // 對話 → 工作資料夾（只處理 Claude；Codex 有自己的記憶）
  const cwdOf = (convId) => { const c = convState()[convId.replace(/^claude:/, "")]; return c?.cwd || null; };

  const SIGNAL_RULE = `
${renderRules()}
`; // 規則文字來自 reply-codes.mjs 註冊表
  // 不在任何專案的對話：用對話名稱當專案（state.pseudo 記錄）
  const allProjects = () => {
    const list = projects.load().slice();
    for (const name of loadState().pseudo || []) if (!list.some((p) => (p.conversations || []).includes(`claude:${name}`))) list.push({ id: `conv:${name}`, name, conversations: [`claude:${name}`], pseudo: true });
    return list;
  };

  function renderOne(target, title, sourceFile, body) {
    const cur = readText(target);
    if (cur != null && !cur.startsWith(MARK)) return { skipped: "已有別人寫的 CLAUDE.md，不覆寫" };
    const out = `${MARK}\n<!-- 由 local-hub 產生，不要直接改這個檔；要改請編輯 ${sourceFile} -->\n\n${body.trim()}\n\n（${title}：可以直接編輯上面那個檔案增修；條列、每條附日期，不寫機密。）\n${title === "共用記憶" ? SIGNAL_RULE : ""}`;
    if (cur === out) return { unchanged: true };
    writeAtomic(target, out);
    return { written: true };
  }

  // 依目前的記憶檔產生所有 CLAUDE.md（檔案沒變就不寫）
  function renderAll() {
    const c = cfg(); if (!c.enabled) return [];
    ensureFiles();
    const results = [];
    const shared = readText(sharedFile()) || "";
    results.push({ target: path.join(c.claudeHome, "CLAUDE.md"), ...renderOne(path.join(c.claudeHome, "CLAUDE.md"), "共用記憶", sharedFile(), shared) });
    // 一個對話可能屬於多個專案：合併
    const byCwd = new Map();
    for (const p of allProjects()) {
      const f = projectFile(p); const body = readText(f);
      if (!body || !body.trim()) continue;
      for (const id of (p.conversations || []).filter((x) => x.startsWith("claude:"))) {
        const cwd = cwdOf(id); if (!cwd) continue;
        const e = byCwd.get(cwd) || { files: [], bodies: [] };
        e.files.push(f); e.bodies.push(body.trim());
        byCwd.set(cwd, e);
      }
    }
    // 不寫進「家目錄、磁碟根目錄、或包含其他對話資料夾的上層資料夾」：Claude Code 會往上層讀 CLAUDE.md，會漏到別的對話
    //（2026-11-24：MyPC 對話管理的工作資料夾是 C:\Users\user）。這種對話改由叫醒開工訊息請它讀記憶檔。
    const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, "");
    const allCwds = Object.values(convState()).map((x) => x?.cwd).filter(Boolean).map(norm);
    const unsafe = (cwd) => { const n = norm(cwd); return n === norm(os.homedir()) || /^[a-z]:$/.test(n) || n.split(/[\\/]/).length <= 2 || allCwds.some((o) => o !== n && o.startsWith(n + path.sep)); };
    for (const [cwd, e] of byCwd) {
      const target = path.join(cwd, "CLAUDE.md");
      if (unsafe(cwd)) {
        const cur = readText(target);
        if (cur != null && cur.startsWith(MARK)) { try { fs.unlinkSync(target); } catch {} }
        results.push({ target, skipped: "上層或家目錄，不寫（改由開工訊息讀記憶檔）" });
        continue;
      }
      results.push({ target, ...renderOne(target, "專案記憶", e.files.join("、"), e.bodies.join("\n\n")) });
    }
    return results;
  }

  // 專案新增的對話文字（cursor 之後）；回傳 { text, cursors, count, lastAt }
  async function newExcerpts(p, st) {
    const cursors = { ...(st.cursors || {}) };
    const chunks = []; let count = 0, lastAt = null;
    for (const id of p.conversations || []) {
      if (!/^(claude|codex):/.test(id)) continue;
      try { await timeline.refresh(id); } catch { continue; }
      let after = cursors[id] ?? null;
      // 第一次：只看最近 300 則
      if (after == null) { const last = timeline.lastSeq(id) || 0; after = Math.max(0, last - 300); }
      for (let guard = 0; guard < 20; guard++) {
        const pg = timeline.page(id, { after, limit: 200 });
        for (const it of pg.items) {
          after = it.seq;
          if (it.kind !== "text" || !it.text) continue;
          if (it.role === "assistant" && !it.final) continue; // 工作過程不要，只要最後回覆
          const who = it.role === "user" ? "使用者" : it.role === "assistant" ? "AI" : it.role === "agent" ? `轉交（${it.source || "程式"}）` : "平台";
          chunks.push(`[${(it.at || "").slice(0, 10)}｜${id.startsWith("codex:") ? "Codex" : "Claude"}｜${who}] ${it.text.replace(/\s+/g, " ").slice(0, 600)}`);
          count++; if (!lastAt || it.at > lastAt) lastAt = it.at;
        }
        if (!pg.hasMore) break;
      }
      cursors[id] = after;
    }
    // 太長只留最新的
    let text = chunks.join("\n"); const max = cfg().maxChars;
    if (text.length > max) text = "（較早的省略）\n" + text.slice(-max);
    return { text, cursors, count, lastAt };
  }

  function defaultRunModel(prompt, input) {
    return new Promise((resolve) => {
      findClaude().then((exe) => {
        if (!exe) return resolve({ ok: false, error: "找不到 claude 程式" });
        const cwd = path.join(dataDir, "memory-work"); fs.mkdirSync(cwd, { recursive: true });
        const p = spawn(exe, ["-p", prompt, "--model", cfg().model, "--tools", "", "--no-session-persistence", "--output-format", "json"], { cwd, windowsHide: true });
        let so = "", se = "";
        const t = setTimeout(() => p.kill(), 5 * 60000);
        p.stdout.on("data", (d) => (so += d)); p.stderr.on("data", (d) => (se += d));
        p.on("error", (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
        p.on("close", (code) => {
          clearTimeout(t);
          let j = null; try { j = JSON.parse(so); } catch {}
          if (code === 0 && j && !j.is_error) resolve({ ok: true, text: String(j.result || "") });
          else resolve({ ok: false, error: (j?.result || se || so || `code ${code}`).toString().slice(0, 300) });
        });
        p.stdin.end(input);
      });
    });
  }

  const PROMPT = `你是「專案記憶整理員」。stdin 有兩段：【目前的專案記憶】與【新增的對話紀錄】。請更新專案記憶，只輸出一個 JSON 物件，不要其他文字：
{"memory": "<更新後整份專案記憶的 Markdown>", "shared": ["<只在確定是跨所有專案都適用的使用者偏好時才放，否則空陣列>"], "changes": "<一句話說明改了什麼；沒改寫「無」>"}
規則：
- 記憶只放這個專案長期有用、不容易從檔案看出來的事：合作夥伴與分工（哪個 Claude／Codex 對話負責什麼、怎麼聯絡）、使用者的決定與偏好、限制與注意事項、重要的進行中目標。不要放一次性的過程、已完成的瑣事、程式細節。
- 格式：第一行「# 專案記憶：<專案名>」，分段「## 合作與分工」「## 決定與偏好」「## 限制與注意」「## 進行中」（沒有內容的段落可省略）；每條一行「- YYYY-MM-DD 內容」，日期用那件事發生的日期。
- 保留仍然正確的舊條目（日期不變）；被新資訊推翻的改寫或刪除；重複的合併。最多 {MAX} 條。
- 只根據提供的內容，不要猜。絕對不要寫密碼、權杖、金鑰、個人帳號等機密。
- 新增的對話紀錄沒有值得記的事，就原樣回傳目前的記憶，changes 寫「無」。`;

  const SIGNAL_RE = /^[ \t>*-]*📝\s*(共用)?記憶[:：]\s*(.+?)\s*$/gm;
  const MERGE_PROMPT = `你是「記憶整理員」。stdin 有【目前的記憶】與【這次要加入的事項】（對話自己標記值得長期記住的）。把事項合併進記憶，只輸出一個 JSON 物件：
{"memory": "<更新後整份記憶的 Markdown>", "changes": "<一句話說明改了什麼>"}
規則：保留原本的標題與段落結構（專案記憶用「## 合作與分工」「## 決定與偏好」「## 限制與注意」「## 進行中」）；每條一行「- YYYY-MM-DD 內容」，日期用事項的日期；新事項和舊條目衝突時以新的為準（改寫或刪除舊的）；重複的合併；每條要能單獨看懂（寫清楚是誰、什麼事、為什麼）；最多 {MAX} 條；不要加入事項以外的猜測；不要寫機密。`;
  // 整體整理（2026-11-24 使用者：記憶不整理會越來越龐大、沒有脈絡）
  const TIDY_PROMPT = `你是「記憶整理員」。stdin 是一份記憶檔，請做整體整理，只輸出一個 JSON 物件：{"memory": "<整理後整份 Markdown>", "changes": "<一句話說明>"}
規則：保留標題與段落（專案記憶：「## 合作與分工」「## 決定與偏好」「## 限制與注意」「## 進行中」）；合併重複或講同一件事的條目；被後面條目推翻的舊條目刪掉；「進行中」裡已經完成或超過一個月沒有後續的移除（重要結果改寫成決定）；每條改寫成單獨看得懂的一句（誰、什麼、為什麼），保留原日期；最多 {MAX} 條，超過就留最重要、最近的；不要新增原文沒有的內容；不要寫機密。今天是 {TODAY}。`;
  const bullets = (s) => (s.match(/^- /gm) || []).length;
  async function tidy(file, title) {
    const c = cfg(); const current = readText(file);
    if (!current || !current.trim()) return { skipped: "空的" };
    const r = await (runModel || defaultRunModel)(TIDY_PROMPT.replace("{MAX}", String(c.maxBullets)).replace("{TODAY}", new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)), current);
    if (!r.ok) return { error: r.error };
    let j = null; try { j = JSON.parse((r.text.match(/\{[\s\S]*\}/) || [""])[0]); } catch {}
    if (!j || typeof j.memory !== "string" || !j.memory.trim().startsWith("#")) return { error: "模型回傳格式不對" };
    // 安全網：整理後條數不能少於一半以下（避免模型把內容大量刪掉）
    if (bullets(j.memory) < Math.min(bullets(current), c.maxBullets) / 2) return { error: `整理後條數太少（${bullets(current)} → ${bullets(j.memory)}），不採用` };
    const changed = j.memory.trim() !== current.trim();
    if (changed) { backup(file); writeAtomic(file, j.memory.trim() + "\n"); }
    fs.appendFileSync(path.join(c.root, "變更紀錄.md"), `- ${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ")}（台灣）｜${title}｜整體整理 ${bullets(current)} → ${bullets(j.memory)} 條｜${String(j.changes || "").slice(0, 200)}\n`);
    return { changed, before: bullets(current), after: bullets(j.memory) };
  }
  // 挑一份需要整理的記憶檔：條數接近上限，或上次整理後有變動且超過 tidyDays
  async function tidyDue() {
    const c = cfg(); const st = loadState(); st.tidied ||= {};
    const files = [[sharedFile(), "共用記憶"], ...allProjects().map((p) => [projectFile(p), `專案記憶：${p.name || p.id}`])];
    for (const [f, title] of files) {
      let mtime = 0; try { mtime = fs.statSync(f).mtimeMs; } catch { continue; }
      const last = st.tidied[f];
      const n = bullets(readText(f) || "");
      const full = n >= c.maxBullets * c.tidyAtRatio;
      const stale = (!last && n >= 10) || (last && mtime > last.mtime && Date.now() - last.at > c.tidyDays * 86400000);
      if (!full && !stale) continue;
      if (last && mtime <= last.mtime) continue; // 整理後沒再變動就不重複整理
      const r = await tidy(f, title);
      const s2 = loadState(); s2.tidied ||= {};
      let m2 = mtime; try { m2 = fs.statSync(f).mtimeMs; } catch {}
      s2.tidied[f] = { at: Date.now(), mtime: m2, result: r.error ? `失敗：${r.error}` : `${r.before} → ${r.after}` };
      saveState(s2);
      log(`記憶整體整理「${title}」：${r.error ? `失敗：${r.error}` : `${r.before} → ${r.after} 條`}`);
      if (!r.error) renderAll();
      return r; // 一次只整理一份
    }
    return null;
  }

  async function mergeInto(file, title, items) {
    const c = cfg();
    const current = readText(file) || `# ${title}\n`;
    const input = `【目前的記憶】\n${current}\n\n【這次要加入的事項】\n${items.map((x) => `- ${(x.at || "").slice(0, 10)}（${x.convId}）${x.text}`).join("\n")}\n`;
    const r = await (runModel || defaultRunModel)(MERGE_PROMPT.replace("{MAX}", String(c.maxBullets)), input);
    if (!r.ok) return { error: r.error };
    let j = null; try { j = JSON.parse((r.text.match(/\{[\s\S]*\}/) || [""])[0]); } catch {}
    if (!j || typeof j.memory !== "string" || !j.memory.trim().startsWith("#")) return { error: "模型回傳格式不對" };
    const changed = j.memory.trim() !== current.trim();
    if (changed) { backup(file); writeAtomic(file, j.memory.trim() + "\n"); }
    fs.appendFileSync(path.join(c.root, "變更紀錄.md"), `- ${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ")}（台灣）｜${title}｜標記 ${items.length} 則｜${String(j.changes || "").slice(0, 200)}\n`);
    return { changed, changes: j.changes };
  }

  // 找新的「📝 記憶」標記（只看 AI 的回覆）；第一次看到某個對話時從最新開始（不回溯舊紀錄）
  async function scanSignals() {
    const c = cfg(); const st = loadState(); st.signalCursors ||= {}; st.pending ||= []; st.reminded ||= {};
    const missing = new Map(), askNeeded = new Map();
    const convs = new Set(Object.keys(convState()).map((n) => `claude:${n}`));
    for (const p of projects.load()) for (const id of p.conversations || []) if (/^(claude|codex):/.test(id)) convs.add(id);
    for (const id of convs) {
      try { await timeline.refresh(id); } catch { continue; }
      let after = st.signalCursors[id];
      if (after == null) { st.signalCursors[id] = timeline.lastSeq(id) || 0; continue; }
      for (let guard = 0; guard < 20; guard++) {
        const pg = timeline.page(id, { after, limit: 200 });
        for (const it of pg.items) {
          after = it.seq;
          if (it.role !== "assistant" || it.kind !== "text" || !it.text) continue;
          let flagged = false;
          for (const m of c.enabled ? it.text.matchAll(SIGNAL_RE) : []) {
            flagged = true;
            const txt = m[2].trim();
            if (/^(無|沒有|none)[。.]?$/i.test(txt)) continue; // 「📝 記憶：無」＝這次沒有要記的
            st.pending.push({ convId: id, at: it.at, scope: m[1] ? "shared" : "project", text: txt.slice(0, 300) });
          }
          // 回合結束的回覆（final）漏了必填控制碼（記憶旗標、執行狀態…，見 reply-codes.mjs）→ 記下來，之後提醒
          if (it.final) {
            const problems = checkReply(it.text, id).filter((x) => c.enabled || x.id !== "memory"); // 記憶關著只管狀態燈
            if (problems.length && missingPolicy(problems).remind) missing.set(id, { it, problems });
            else missing.delete(id); // 之後的回覆都齊全就不算漏
            if (String(parseCodes(it.text).status.value || "").startsWith("需要使用者處理")) askNeeded.set(id, it); else askNeeded.delete(id);
          }
        }
        if (!pg.hasMore) break;
      }
      st.signalCursors[id] = after;
    }
    // 提醒：每個對話 remindHours 小時內最多一次（避免一直來回；提醒本身也會花它一個回合）
    if (c.enforce && remind) {
      for (const [id, { it, problems }] of missing) {
        const last = st.reminded[id];
        if (last && Date.now() - Date.parse(last) < c.remindHours * 3600000) continue;
        st.reminded[id] = new Date().toISOString();
        try {
          await remind(id, reminderText(problems, (it.at || "").slice(0, 16).replace("T", " ")));
          log(`回覆控制碼：「${id}」漏寫 ${problems.map((p) => p.id).join("、")}，已提醒`);
        } catch (e) { log(`記憶旗標提醒「${id}」失敗：${e.message}`); }
      }
    }
    // 標了「需要使用者處理」卻沒登記問題：提醒一次（只有要使用者選擇／回答時才需要登記）
    if (c.enforce && remind) {
      for (const [id, it] of askNeeded) {
        if (hasOpenQuestion(id)) continue;
        const key = `ask:${id}`, last = st.reminded[key];
        if (last && Date.now() - Date.parse(last) < c.remindHours * 3600000) continue;
        st.reminded[key] = new Date().toISOString();
        try { await remind(id, askReminderText((it.at || "").slice(0, 16).replace("T", " "))); log(`問使用者：「${id}」標了需要使用者處理但沒登記問題，已提醒`); }
        catch (e) { log(`問使用者提醒「${id}」失敗：${e.message}`); }
      }
    }
    saveState(st);
    return st.pending.length;
  }

  // 把待處理的標記合併進記憶檔（有標記才呼叫模型）
  async function processSignals() {
    const st = loadState(); const pending = st.pending || [];
    if (!pending.length) return { merged: 0 };
    const results = [];
    const shared = pending.filter((x) => x.scope === "shared");
    const proj = pending.filter((x) => x.scope === "project");
    const groups = new Map(); const dropped = [];
    for (const x of proj) {
      let ps = allProjects().filter((p) => (p.conversations || []).includes(x.convId));
      if (!ps.length && x.convId.startsWith("claude:")) {
        const name = x.convId.slice(7); const s2 = loadState(); s2.pseudo = [...new Set([...(s2.pseudo || []), name])]; saveState(s2);
        ps = [{ id: `conv:${name}`, name, conversations: [x.convId], pseudo: true }];
      }
      if (!ps.length) { dropped.push(x); continue; } // Codex 對話不在任何專案：不處理
      for (const p of ps) { const g = groups.get(p.id) || { p, items: [] }; g.items.push(x); groups.set(p.id, g); }
    }
    const done = new Set(dropped); let failed = false;
    for (const { p, items } of groups.values()) {
      const r = await mergeInto(projectFile(p), `專案記憶：${p.name || p.id}`, items);
      results.push({ project: p.name, ...r });
      if (r.error) { failed = true; log(`記憶標記合併「${p.name}」失敗：${r.error}`); } else items.forEach((x) => done.add(x));
    }
    if (shared.length) {
      const r = await mergeInto(sharedFile(), "共用記憶（所有 Claude 對話）", shared);
      results.push({ project: "共用", ...r });
      if (r.error) { failed = true; log(`共用記憶標記合併失敗：${r.error}`); } else shared.forEach((x) => done.add(x));
    }
    const s3 = loadState(); s3.pending = (s3.pending || []).filter((x) => !pending.some((y) => done.has(y) && y.convId === x.convId && y.at === x.at && y.text === x.text)); saveState(s3);
    renderAll();
    log(`記憶標記：處理 ${done.size} 則${failed ? "（有失敗，下次再試）" : ""}`);
    return { merged: done.size, results };
  }

  function backup(f) {
    const cur = readText(f); if (cur == null) return;
    const dir = path.join(cfg().root, ".history"); fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(f, ".md");
    fs.writeFileSync(path.join(dir, `${base}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`), cur);
    const old = fs.readdirSync(dir).filter((n) => n.startsWith(base + "-")).sort().slice(0, -20);
    for (const n of old) { try { fs.unlinkSync(path.join(dir, n)); } catch {} }
  }

  // 整理一個專案。force：不看閒置／間隔條件（手動或測試）
  async function consolidate(p, { force = false } = {}) {
    const c = cfg(); const all = loadState(); const st = all.projects[p.id] || {};
    const ex = await newExcerpts(p, st);
    if (!force) {
      if (ex.count < c.minNewItems) return { skipped: `新內容太少（${ex.count}）` };
      if (ex.lastAt && Date.now() - Date.parse(ex.lastAt) < c.idleMinutes * 60000) return { skipped: "還在進行中，等閒置" };
      if (Date.now() - Date.parse(ex.lastAt || 0) > c.activeDays * 86400000 && st.cursors) return { skipped: "太久沒活動" };
    }
    const f = projectFile(p);
    const current = readText(f) || `# 專案記憶：${p.name || p.id}\n`;
    if (!ex.count) { all.projects[p.id] = { ...st, cursors: ex.cursors, lastRunAt: new Date().toISOString() }; saveState(all); return { skipped: "沒有新內容" }; }
    const input = `【專案】${p.name || p.id}（負責對話：${(p.conversations || []).join("、")}）\n\n【目前的專案記憶】\n${current}\n\n【新增的對話紀錄】\n${ex.text}\n`;
    const r = await (runModel || defaultRunModel)(PROMPT.replace("{MAX}", String(c.maxBullets)), input);
    if (!r.ok) { all.projects[p.id] = { ...st, lastRunAt: new Date().toISOString(), lastError: r.error }; saveState(all); log(`記憶整理「${p.name}」失敗：${r.error}`); return { error: r.error }; }
    let j = null; try { j = JSON.parse((r.text.match(/\{[\s\S]*\}/) || [""])[0]); } catch {}
    if (!j || typeof j.memory !== "string" || !j.memory.trim().startsWith("#")) { all.projects[p.id] = { ...st, lastRunAt: new Date().toISOString(), lastError: "模型回傳格式不對" }; saveState(all); return { error: "模型回傳格式不對", raw: r.text.slice(0, 300) }; }
    const changed = j.memory.trim() !== current.trim();
    if (changed) { backup(f); writeAtomic(f, j.memory.trim() + "\n"); }
    const sharedAdds = (Array.isArray(j.shared) ? j.shared : []).map((s) => String(s).trim()).filter((s) => s && s.length < 300);
    if (sharedAdds.length) {
      const sh = readText(sharedFile()) || "# 共用記憶（所有 Claude 對話）\n";
      const add = sharedAdds.filter((s) => !sh.includes(s.replace(/^-\s*/, ""))).map((s) => (s.startsWith("-") ? s : `- ${new Date().toISOString().slice(0, 10)} ${s}`));
      if (add.length) { backup(sharedFile()); writeAtomic(sharedFile(), sh.trimEnd() + "\n" + add.join("\n") + "\n"); }
    }
    if (changed || sharedAdds.length) fs.appendFileSync(path.join(c.root, "變更紀錄.md"), `- ${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ")}（台灣）｜${p.name}｜${String(j.changes || "").slice(0, 200)}${sharedAdds.length ? `｜共用 +${sharedAdds.length}` : ""}\n`);
    all.projects[p.id] = { cursors: ex.cursors, lastRunAt: new Date().toISOString(), lastChangeAt: changed ? new Date().toISOString() : st.lastChangeAt || null, lastError: null };
    saveState(all);
    renderAll();
    log(`記憶整理「${p.name}」：${changed ? "已更新" : "沒有變更"}（${ex.count} 則新內容）${sharedAdds.length ? `；共用記憶 +${sharedAdds.length}` : ""}`);
    return { changed, changes: j.changes, count: ex.count, shared: sharedAdds };
  }

  // 巡檢：重新產生 CLAUDE.md；挑一個到期的專案整理
  let running = false;
  async function tick() {
    const c = cfg(); if (running) return;
    running = true;
    try {
      if (!c.enabled) { await scanSignals(); return; } // 只提醒漏寫的狀態，不整理記憶、不呼叫模型
      renderAll();
      if (c.mode !== "scan") { if ((await scanSignals()) > 0) await processSignals(); else await tidyDue(); return; }
      const all = loadState();
      const due = projects.load().filter((p) => (p.conversations || []).some((x) => /^(claude|codex):/.test(x)))
        .filter((p) => { const s = all.projects[p.id]; return !s?.lastRunAt || Date.now() - Date.parse(s.lastRunAt) > c.minHours * 3600000; })
        .sort((a, b) => (all.projects[a.id]?.lastRunAt || "").localeCompare(all.projects[b.id]?.lastRunAt || ""));
      for (const p of due) {
        const r = await consolidate(p);
        if (!r.skipped) break; // 一次只真的整理一個（花額度的）
      }
    } catch (e) { log(`記憶巡檢錯誤：${e.message}`); }
    finally { running = false; }
  }
  return { tick, renderAll, consolidate, scanSignals, processSignals, tidy, tidyDue, projectFile, sharedFile, ensureFiles };
}
