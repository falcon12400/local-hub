// 階段 0：平台測量（使用者 #3160／PLAN.md）。只記錄，不改變任何行為。
// - 事件迴圈停頓：每 100 ms 量一次落後多少；超過門檻就寫 logs/perf.log，並附當時還在處理的請求（停頓期間卡住的通常就是它們）。
// - 慢請求：回應超過門檻（預設 1000 ms）就記端點（數字與長編號正規化）、狀態碼、耗時。
// - 記憶體內保留最近的耗時分布，給 GET /api/perf 看。
import fs from "node:fs";
import path from "node:path";
import inspector from "node:inspector";

const norm = (url) => String(url).split("?")[0]
  .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:uuid")
  .replace(/\/\d+(?=\/|$)/g, "/:n")
  .replace(/\/(claude|codex|agy|hub):[^/]+/g, "/:conv")
  .slice(0, 120);

export function createPerfWatch({ logsDir, lagThresholdMs = 500, slowRequestMs = 1000, now = Date.now, profileWindowMs = 20_000, profileStallMs = 1000, profile = process.env.LOCAL_HUB_PERF_PROFILE !== "0" } = {}) {
  const logFile = path.join(logsDir, "perf.log");
  const write = (line) => { try { fs.appendFileSync(logFile, `[${new Date(now()).toISOString()}] ${line}\n`); } catch {} };
  const inflight = new Map(); // id -> { label, startedAt }
  let nextId = 1;
  const recent = []; // { at, ms, label, status }
  const lags = []; // { at, ms }
  const keep = (arr, item, max = 300) => { arr.push(item); if (arr.length > max) arr.shift(); };

  // 找出「誰在霸占事件迴圈」：用 CPU 取樣分析，每 20 秒一個視窗；只有視窗內出現 ≥1 秒停頓才分析並把耗時最多的函式寫進日誌
  let windowHadStall = false;
  let session = null; let profTimer = null;
  // 耗時歸給「最近的平台程式碼呼叫者」（src/ 底下的函式），而不是 read／open／run 這類原生呼叫本身
  const topSelf = (prof) => {
    const byId = new Map(prof.nodes.map((n) => [n.id, n])); const parent = new Map();
    for (const n of prof.nodes) for (const c of n.children || []) parent.set(c, n.id);
    const isMine = (f) => /\/src\//.test(String(f.url || "").replace(/\\/g, "/")) && !/perf-watch/.test(f.url);
    const label = (f) => `${f.functionName || "(匿名)"} ${String(f.url || "").replace(/^file:\/\/\//, "").split("/").slice(-2).join("/")}:${f.lineNumber + 1}`;
    const agg = new Map();
    prof.samples.forEach((id, i) => {
      const dt = prof.timeDeltas[i] || 0; const leaf = byId.get(id)?.callFrame; if (!leaf || /^\((idle|program)\)$/.test(leaf.functionName)) return;
      let cur = id, owner = null, native = leaf.functionName || "(匿名)";
      while (cur != null) { const f = byId.get(cur)?.callFrame; if (f && isMine(f)) { owner = f; break; } cur = parent.get(cur); }
      const key = owner ? `${label(owner)} ←${native}` : label(leaf);
      agg.set(key, (agg.get(key) || 0) + dt);
    });
    return [...agg].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, us]) => `${k} ${Math.round(us / 1000)}ms`).join(" | ");
  };
  const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  async function cycle() {
    try {
      const r = await post("Profiler.stop");
      if (windowHadStall && r?.profile) write(`CPU 取樣（含停頓的 ${profileWindowMs / 1000} 秒視窗）耗時最多：${topSelf(r.profile)}`);
    } catch {}
    windowHadStall = false;
    try { await post("Profiler.start"); } catch {}
  }
  if (profile) {
    try {
      session = new inspector.Session(); session.connect();
      post("Profiler.enable").then(() => post("Profiler.setSamplingInterval", { interval: 5000 })).then(() => post("Profiler.start")).then(() => { profTimer = setInterval(cycle, profileWindowMs); profTimer.unref(); }).catch(() => {});
    } catch { session = null; }
  }

  let last = now();
  const timer = setInterval(() => {
    const t = now();
    const lag = t - last - 100;
    last = t;
    if (lag >= lagThresholdMs) {
      keep(lags, { at: new Date(t).toISOString(), ms: lag });
      const pending = [...inflight.values()].map((x) => `${x.label}(${t - x.startedAt}ms)`).slice(0, 8).join(", ") || "無";
      write(`事件迴圈停頓 ${lag} ms；停頓期間仍在處理：${pending}`);
      if (lag >= profileStallMs) windowHadStall = true;
    }
  }, 100);
  timer.unref();

  function track(req, res, source = "app") {
    const id = nextId++;
    const startedAt = now();
    const label = `${source} ${req.method} ${norm(req.url)}`;
    inflight.set(id, { label, startedAt });
    let done = false;
    const finish = (aborted) => {
      if (done) return; done = true;
      inflight.delete(id);
      const ms = now() - startedAt;
      keep(recent, { at: new Date(startedAt).toISOString(), ms, label, status: aborted ? 0 : res.statusCode });
      if (ms >= slowRequestMs) write(`慢請求 ${ms} ms ${label} → ${aborted ? "中斷" : res.statusCode}`);
    };
    res.on("finish", () => finish(false));
    res.on("close", () => finish(!res.writableFinished));
  }

  function summary() {
    const ms = recent.map((r) => r.ms).sort((a, b) => a - b);
    const q = (p) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] : 0);
    return {
      requests: ms.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: ms[ms.length - 1] ?? 0,
      slowest: [...recent].sort((a, b) => b.ms - a.ms).slice(0, 5),
      recentEventLoopStalls: lags.slice(-10), inflight: inflight.size,
    };
  }

  return { track, summary, stop: () => { clearInterval(timer); clearInterval(profTimer); try { session?.disconnect(); } catch {} } };
}
