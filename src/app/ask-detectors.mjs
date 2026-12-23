// ❓ 詢問的異常檢測模組（2026-12-09 使用者 #2097／#2098／#2099）
// 設計：每個檢測是一個獨立模組 { id, title, tier, intervalSec, params, check(ctx) }，用 register() 註冊；
// 之後發現新問題，只要註冊新模組；每個模組的啟用與週期（intervalSec）、門檻（params）可在不改程式的情況下調整，
// 設定存在 data/ask-detectors.json，由 GET／POST /api/app/ask-detectors 查看與修改。
// tier：0＝幾乎免費（讀平台已有的狀態，可每 20 秒）；1＝便宜（讀紀錄檔）；2＝較貴（讀視窗內容，只在懷疑時用，尚未實作）。
// check(ctx) 回傳 null（沒問題）或 { code, severity: "info"|"warn"|"alert", note }；
// 同一則 ❓ 同一模組同一個 code 只通知一次（code 變了才再通知），每次執行結果都記進 ask_detector_state 供事後查證。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const iso = (ms = Date.now()) => new Date(ms).toISOString();

export function createAskDetectors({ db, dataDir, log = () => {} }) {
  const cfgFile = path.join(dataDir, "ask-detectors.json");
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile, "utf8")); } catch { return {}; } };
  db.exec("CREATE TABLE IF NOT EXISTS ask_detector_state (msg_id INTEGER NOT NULL, detector TEXT NOT NULL, last_run_at TEXT, last_code TEXT, last_severity TEXT, last_note TEXT, notified_code TEXT, notified_at TEXT, runs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (msg_id, detector))");
  const mods = new Map();

  function register(def) {
    if (!def?.id || typeof def.check !== "function") throw new Error("檢測模組需要 id 與 check()");
    mods.set(def.id, { tier: 0, intervalSec: 20, params: {}, enabled: true, title: def.id, description: "", ...def });
  }
  // 有效設定＝程式預設＋使用者在 data/ask-detectors.json 的覆寫
  const effective = (m) => { const o = readCfg()[m.id] || {}; return { enabled: o.enabled ?? m.enabled, intervalSec: Math.max(5, Number(o.intervalSec) || m.intervalSec), params: { ...m.params, ...(o.params || {}) } }; };
  function list() {
    return [...mods.values()].map((m) => ({ id: m.id, title: m.title, description: m.description, tier: m.tier, defaults: { enabled: m.enabled, intervalSec: m.intervalSec, params: m.params }, effective: effective(m) }));
  }
  function configure(id, patch = {}) {
    const m = mods.get(id);
    if (!m) return { error: "沒有這個檢測模組" };
    const cfg = readCfg(); const cur = cfg[id] || {};
    if (patch.enabled !== undefined) cur.enabled = Boolean(patch.enabled);
    if (patch.intervalSec !== undefined) { const n = Number(patch.intervalSec); if (!(n >= 5 && n <= 86400)) return { error: "intervalSec 要在 5～86400 秒之間" }; cur.intervalSec = n; }
    if (patch.params && typeof patch.params === "object") cur.params = { ...(cur.params || {}), ...patch.params };
    if (patch.reset) delete cfg[id]; else cfg[id] = cur;
    fs.writeFileSync(cfgFile + ".tmp", JSON.stringify(cfg, null, 2)); fs.renameSync(cfgFile + ".tmp", cfgFile);
    return { ok: true, detector: list().find((x) => x.id === id) };
  }

  const getState = db.prepare("SELECT * FROM ask_detector_state WHERE msg_id = ? AND detector = ?");
  const putRun = db.prepare("INSERT INTO ask_detector_state (msg_id, detector, last_run_at, last_code, last_severity, last_note, runs) VALUES (?,?,?,?,?,?,1) ON CONFLICT(msg_id, detector) DO UPDATE SET last_run_at = excluded.last_run_at, last_code = excluded.last_code, last_severity = excluded.last_severity, last_note = excluded.last_note, runs = runs + 1");
  const putNotified = db.prepare("UPDATE ask_detector_state SET notified_code = ?, notified_at = ? WHERE msg_id = ? AND detector = ?");

  // 對一則 ❓ 跑所有到期的模組；notify(finding) 由呼叫端實際送通知。回傳這次產生的發現。
  async function runFor(ctx, notify) {
    const out = [];
    for (const m of mods.values()) {
      const e = effective(m);
      if (!e.enabled) continue;
      const st = getState.get(ctx.ask.id, m.id);
      if (st?.last_run_at && Date.now() - Date.parse(st.last_run_at) < e.intervalSec * 1000) continue;
      let f = null;
      try { f = await m.check({ ...ctx, params: e.params }); } catch (err) { f = { code: "detector-error", severity: "info", note: `檢測模組 ${m.id} 執行失敗：${String(err.message).slice(0, 120)}`, silent: true }; }
      putRun.run(ctx.ask.id, m.id, iso(), f?.code ?? null, f?.severity ?? null, f?.note ?? null);
      if (!f || f.silent) continue;
      if (st?.notified_code === f.code) continue; // 同一個狀態只通知一次
      const finding = { ...f, detector: m.id, title: m.title, tier: m.tier, waitedMin: ctx.waitedMin };
      out.push(finding);
      putNotified.run(f.code, iso(), ctx.ask.id, m.id);
      log(`[❓檢測] #${ctx.ask.id} ${ctx.targetConv}：${m.id}／${f.code}／${f.severity}（已等 ${ctx.waitedMin} 分）`);
      try { await notify(finding); } catch {}
    }
    return out;
  }
  const history = (msgId) => db.prepare("SELECT detector, last_run_at AS lastRunAt, last_code AS lastCode, last_severity AS lastSeverity, last_note AS lastNote, notified_code AS notifiedCode, notified_at AS notifiedAt, runs FROM ask_detector_state WHERE msg_id = ? ORDER BY detector").all(msgId);

  registerBuiltins(register);
  // 外掛：detectors 資料夾裡不以底線開頭的 .mjs，預設匯出一個模組定義（或陣列）；壞掉的檔案只記錄、不影響其他模組
  async function loadPlugins(dir) {
    let files = []; try { files = fs.readdirSync(dir).filter((x) => x.endsWith(".mjs") && !x.startsWith("_")); } catch { return []; }
    const loaded = [];
    for (const file of files) {
      try { const mod = await import(pathToFileURL(path.join(dir, file)).href); for (const d of [mod.default].flat().filter(Boolean)) { register(d); loaded.push(d.id); } }
      catch (e) { log(`[❓檢測] 外掛 ${file} 載入失敗：${String(e.message).slice(0, 120)}`); }
    }
    return loaded;
  }
  return { register, list, configure, runFor, history, loadPlugins };
}

// ctx：{ ask, askerConv, targetConv, waitedMin, target（對話清單的一筆，可能 null）, busy（布林，含 Codex 回合）, transcriptIdleMin（最後紀錄距今分鐘，可能 null）, params }
function registerBuiltins(register) {
  // 額度用完（2026-12-14 使用者 #2942）：對方額度用完時不會有回覆，這是已知原因不是異常——只通知一次「預計幾點恢復」（info，不產生事件與改善提案），其他檢測此時一律不報。
  register({
    id: "quota-exhausted", title: "對方額度用完", tier: 0, intervalSec: 60, params: {},
    description: "對方（Claude／Codex／Antigravity）額度已用完，預計恢復前不會回覆。只通知一次，不算異常。ctx.quota 由平台填入（額度提示文字）。",
    check: (c) => (c.quota ? { code: "quota-exhausted", severity: "info", note: String(c.quota).replace(/^⚠\s*/, "").slice(0, 200) } : null),
  });
  register({
    id: "no-process", title: "對方程序不在", tier: 0, intervalSec: 20, params: { graceMinutes: 1 },
    description: "找不到對話，或 Claude 程序已不在（睡著／凍結）。送達後超過寬限分鐘仍沒回覆就通知。",
    check: (c) => {
      if (c.quota || c.waitedMin < c.params.graceMinutes) return null;
      if (!c.target) return { code: "missing", severity: "alert", note: "【異常】平台找不到這個對話（可能已結束或改名）" };
      if (["sleeping", "frozen"].includes(c.target.state)) return { code: c.target.state, severity: "alert", note: `【異常】對方目前${c.target.state === "frozen" ? "凍結" : "沒有執行中的程序（睡著）"}，沒有回覆這則 ❓` };
      return null;
    },
  });
  register({
    id: "waiting-dialog", title: "對方卡在等授權／對話框", tier: 0, intervalSec: 20, params: {},
    description: "Claude 顯示在等授權或有對話框開著，需要有人按確認才能繼續。",
    check: (c) => {
      if (c.quota || c.target?.state !== "waiting") return null;
      return { code: "waiting", severity: "alert", note: `【異常】對方卡在等待操作（${c.target.waitingFor || "對話框"}），需要有人處理才會繼續；不是沒看到你的 ❓` };
    },
  });
  register({
    id: "idle-no-reply", title: "對方空閒但沒回覆", tier: 0, intervalSec: 20, params: { graceMinutes: 3 },
    description: "對方回合已結束（空閒），卻沒有用 send 回覆也沒有最終回覆。",
    check: (c) => {
      if (c.quota || !c.target || c.busy || c.target.state !== "idle" || c.waitedMin < c.params.graceMinutes) return null;
      return { code: "idle-no-reply", severity: "alert", note: "【異常】對方目前空閒，但沒有回覆這則 ❓，可能沒處理到" };
    },
  });
  register({
    id: "transcript-stalled", title: "對方忙碌但紀錄停滯", tier: 1, intervalSec: 60, params: { stalledMinutes: 3, confirmMinutes: 2 },
    description: "對方顯示忙碌，但「送達之後」對話紀錄已超過門檻分鐘沒有新內容，而且再持續確認幾分鐘仍成立，才算可能卡住（也可能在跑長時間工作）。",
    check: (c) => {
      // 停滯只從送達後起算：發問前的閒置不算（對話管理漏洞 #178 第 2 步；28/37 筆在已等 0 分鐘時誤報）。
      // 門檻後再多確認 confirmMinutes（每分鐘檢查一次＝連續多次成立），1 分鐘內自己恢復的就不報。
      if (c.quota || !c.busy || c.transcriptIdleMin == null) return null;
      const idle = Math.min(c.transcriptIdleMin, c.waitedMin ?? 0);
      if (idle < c.params.stalledMinutes + (c.params.confirmMinutes ?? 0)) return null;
      return { code: "stalled", severity: "warn", note: `【可能卡住】對方顯示忙碌，但送達後對話紀錄已 ${Math.floor(idle)} 分鐘沒有新內容（也可能在跑長時間工作）` };
    },
  });
  register({
    id: "screen-peek", title: "讀視窗畫面確認", tier: 2, intervalSec: 300, params: { minWaitMinutes: 5, cooldownMinutes: 10, idleSignalMinutes: 3 },
    description: "（較貴，只在懷疑時）已等超過門檻，且對方空閒、等待中，或忙碌但紀錄停滯時，唯讀 attach 讀一次畫面（不打字、不按 Enter），辨識授權視窗、選單、額度提示、沒送出的草稿。每次使用都記進 screen_peek_log，可用 /api/app/screen-peek/summary 檢討效益與干擾。",
    check: async (c) => {
      if (c.quota || !c.peek || !String(c.targetConv).startsWith("claude:") || !c.target) return null;
      if (c.waitedMin < c.params.minWaitMinutes || ["sleeping", "frozen"].includes(c.target.state)) return null;
      const stalled = c.busy && c.transcriptIdleMin != null && c.transcriptIdleMin >= c.params.idleSignalMinutes;
      if (!(["waiting", "idle"].includes(c.target.state) || stalled)) return null;
      const r = await c.peek({ cooldownMinutes: c.params.cooldownMinutes, reason: stalled ? "busy-stalled" : c.target.state });
      if (!r || r.skipped || !r.ok) return null;
      if (r.actionable) return { code: `screen-${r.kind}`, severity: "alert", note: `【視窗畫面】${r.label}。畫面摘要：${r.excerpt}` };
      return { code: `screen-${r.kind}`, severity: "info", silent: true, note: `${r.label}（不通知）` };
    },
  });
  register({
    id: "still-working", title: "對方仍在處理（定期回報）", tier: 0, intervalSec: 60, params: { atMinutes: [10, 30, 90] },
    description: "對方忙碌中時，在這些等待分鐘各通知一次「仍在處理，不需要重問」。",
    check: (c) => {
      if (!c.busy) return null;
      const reached = (c.params.atMinutes || []).filter((x) => c.waitedMin >= x);
      if (!reached.length) return null;
      return { code: `waited-${reached[reached.length - 1]}`, severity: "info", note: "對方仍在忙碌中（回合還沒結束），平台會繼續監看，不需要重問" };
    },
  });
}
