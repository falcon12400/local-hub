// 外掛執行（架構第 3 步，使用者 #3935／#3942）：外掛的程式一律在獨立行程跑，不載入平台本身。
// - 外掛在 plugin.json 宣告 provides.jobs（多久跑一次哪個 .mjs）與 capabilities（要用核心的哪些能力）。
// - 平台定時啟動它：node <外掛資料夾>/<run>，只給最少的環境變數，逾時就砍，輸出寫 logs/plugins/<id>.log。
// - 外掛只能透過本機的外掛 API（/api/plugin/v1/*，附這次啟動發的權杖）跟核心互動，且只能用宣告過、使用者看過的能力。
// - 連續失敗 5 次就暫停到下次重啟；安全模式時完全不跑。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";

export const CAPABILITIES = {
  "conversations.read": "讀對話清單與狀態（不含內容）",
  "quota.read": "讀各家額度是否用完",
  "messages.send": "以「外掛」名義傳訊息給對話（標示來源，不代表使用者授權）",
};
const MAX_FAILS = 5, LOG_MAX = 1024 * 1024;

export function createPluginHost({ plugins, dataDir, logsDir, port, core, spawn = nodeSpawn, now = () => Date.now(), log = () => {} }) {
  const tokens = new Map(); // token → plugin id（只在這次啟動有效）
  const tokenFor = (id) => { for (const [t, i] of tokens) if (i === id) return t; const t = crypto.randomBytes(24).toString("hex"); tokens.set(t, id); return t; };
  const jobs = new Map(); // `${id}/${job}` → { nextAt, running, fails, paused, lastExit, lastAt }
  const logDir = path.join(logsDir, "plugins");

  function writeLog(id, text) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const f = path.join(logDir, `${id}.log`);
      try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, f + ".1"); } catch {}
      fs.appendFileSync(f, text);
    } catch {}
  }

  function runJob(p, job, st) {
    const file = path.join(p.dir, job.run);
    const dataFor = path.join(dataDir, "plugin-data", p.id); fs.mkdirSync(dataFor, { recursive: true });
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      HUB_API: `http://127.0.0.1:${port}/api/plugin/v1`, HUB_PLUGIN_ID: p.id, HUB_PLUGIN_TOKEN: tokenFor(p.id), HUB_PLUGIN_DATA: dataFor };
    st.running = true; st.lastAt = new Date(now()).toISOString();
    const started = now();
    writeLog(p.id, `\n=== ${st.lastAt} 執行 ${job.id}（${job.run}）\n`);
    let child;
    try { child = spawn(process.execPath, [file], { cwd: p.dir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { st.running = false; return finish(p, job, st, -1, `啟動失敗：${e.message}`); }
    const out = (b) => writeLog(p.id, String(b));
    child.stdout?.on("data", out); child.stderr?.on("data", out);
    const timer = setTimeout(() => { try { child.kill(); } catch {} writeLog(p.id, `（超過 ${job.timeoutSec} 秒，已停止）\n`); }, job.timeoutSec * 1000);
    timer.unref?.();
    child.on("error", (e) => writeLog(p.id, `錯誤：${e.message}\n`));
    child.on("close", (code) => { clearTimeout(timer); st.running = false; finish(p, job, st, code ?? -1, `結束 code=${code}，${Math.round((now() - started) / 100) / 10} 秒`); });
  }
  function finish(p, job, st, code, msg) {
    st.lastExit = code;
    writeLog(p.id, msg + "\n");
    if (code === 0) st.fails = 0;
    else if (++st.fails >= MAX_FAILS) { st.paused = true; log(`[外掛] ${p.id}/${job.id} 連續失敗 ${st.fails} 次，暫停到下次重啟`); }
  }

  // 每次 tick：只跑「已啟用、內容沒變、不在安全模式」的外掛
  function tick() {
    if (plugins.safeMode()) return;
    const t = now();
    for (const p of plugins.list()) {
      if (p.state !== "enabled") continue;
      for (const job of p.jobs || []) {
        const key = `${p.id}/${job.id}`;
        let st = jobs.get(key);
        if (!st) { st = { nextAt: t + 5000, running: false, fails: 0, paused: false, lastExit: null, lastAt: null }; jobs.set(key, st); }
        if (st.running || st.paused || t < st.nextAt) continue;
        st.nextAt = t + job.everySec * 1000;
        runJob(p, job, st);
      }
    }
  }
  const status = () => [...jobs].map(([k, s]) => ({ job: k, running: s.running, fails: s.fails, paused: s.paused, lastExit: s.lastExit, lastAt: s.lastAt }));

  // 外掛 API：只收本機、附權杖、而且只能用外掛宣告過的能力
  async function handle(req, res, url, { send, readBody }) {
    if (!url.pathname.startsWith("/api/plugin/v1/")) return false;
    const id = tokens.get(String(req.headers["x-plugin-token"] || ""));
    if (!id) { send(res, 401, { error: "需要外掛權杖（X-Plugin-Token）" }); return true; }
    const p = plugins.list().find((x) => x.id === id);
    if (!p || p.state !== "enabled") { send(res, 403, { error: "外掛沒有啟用" }); return true; }
    const need = (cap) => { if ((p.capabilities || []).includes(cap)) return true; send(res, 403, { error: `外掛沒有宣告能力 ${cap}` }); return false; };
    const route = url.pathname.slice("/api/plugin/v1/".length);
    try {
      if (req.method === "GET" && route === "conversations") { if (need("conversations.read")) send(res, 200, { items: core.conversations() }); return true; }
      if (req.method === "GET" && route === "quota") { if (need("quota.read")) send(res, 200, await core.quota()); return true; }
      if (req.method === "POST" && route === "send") {
        if (!need("messages.send")) return true;
        const b = await readBody(req);
        const to = String(b.to || ""), text = String(b.text || "").trim();
        if (!to || !text) { send(res, 400, { error: "要有 to 與 text" }); return true; }
        const r = core.send(to, text.slice(0, 2000), `plugin:${id}`);
        writeLog(id, `[送訊] → ${to}：${text.slice(0, 80)}\n`);
        send(res, r?.code || 200, r?.body || { ok: true }); return true;
      }
      send(res, 404, { error: "沒有這個外掛 API" }); return true;
    } catch (e) { send(res, 500, { error: String(e.message || e).slice(0, 200) }); return true; }
  }
  return { tick, handle, status, tokenFor };
}
