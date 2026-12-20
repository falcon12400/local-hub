// 訊息沒回應就檢查（2026-12-11 使用者 #2311、#2315）。規則說明：docs/platform-admin/RESPONSE-WATCH.md。
// 不分使用者或對話發起；平台能解的自己解，需要人按的通知使用者，其餘交給對話總管。同一件事只處理一次。
const DEFAULTS = { enabled: true, undeliveredMinutes: 5, noReplyMinutes: 10, waitingMinutes: 1, windowMinutes: 120, stewards: [], stewardPerHour: 4 };

export function createResponseWatch({ db, config = () => ({}), rows, isDraining = () => false, replied, quotaNotice, notifyUser, tell, log = () => {}, now = () => Date.now() }) {
  db.exec("CREATE TABLE IF NOT EXISTS response_watch (key TEXT PRIMARY KEY, at TEXT NOT NULL, action TEXT)");
  const done = (key) => Boolean(db.prepare("SELECT 1 FROM response_watch WHERE key = ?").get(key));
  const mark = (key, action) => db.prepare("INSERT OR REPLACE INTO response_watch (key, at, action) VALUES (?,?,?)").run(key, new Date(now()).toISOString(), action);
  // 只追安裝之後的訊息，第一次啟用不翻舊帳
  if (!done("since")) mark("since", "installed");
  const since = Date.parse(db.prepare("SELECT at FROM response_watch WHERE key = 'since'").get().at);
  const waitingSince = new Map();
  const stewardAsks = [];
  let running = false;

  const nameOf = (id) => id.replace(/^claude:/, "");
  const active = (c, minutes) => Boolean(c) && (c.busy || (c.id.startsWith("codex:") && c.lastActivityAt && now() - Date.parse(c.lastActivityAt) < minutes * 60000));

  // 總管（Claude 或 Codex 擇一）：照設定順序挑第一個能用的——不是出問題的那個、沒停在確認視窗、額度沒用完
  async function pickSteward(cfg, convs, avoid) {
    for (const id of cfg.stewards || []) {
      if (id === avoid) continue;
      if (convs.get(id)?.state === "waiting") continue;
      if (await quotaNotice(id)) continue;
      return id;
    }
    return null;
  }

  async function askSteward(cfg, convs, key, target, problem) {
    while (stewardAsks.length && now() - stewardAsks[0] > 3600000) stewardAsks.shift();
    const steward = stewardAsks.length < cfg.stewardPerHour ? await pickSteward(cfg, convs, target) : null;
    if (!steward) { notifyUser(target, `${problem}（目前沒有可以代查的對話總管，請你看一下）`); return mark(key, "user:no-steward"); }
    stewardAsks.push(now());
    tell(steward, `📢【平台請總管代查，不用回覆平台】${problem}。平台判斷不出原因。請查看該對話並處理；需要使用者決定或操作時，由你告訴使用者。`);
    return mark(key, `steward:${steward}`);
  }

  async function check(all) {
    const cfg = { ...DEFAULTS, ...config() };
    if (!cfg.enabled || running) return;
    running = true;
    try {
      const convs = new Map(all.map((c) => [c.id, c]));
      // 1. 停在確認視窗：不必有人在等回覆
      for (const c of all) {
        if (c.state !== "waiting") { waitingSince.delete(c.id); continue; }
        const w = waitingSince.get(c.id) || { since: now(), told: false };
        waitingSince.set(c.id, w);
        if (!w.told && now() - w.since >= cfg.waitingMinutes * 60000) {
          w.told = true;
          notifyUser(c.id, `「${nameOf(c.id)}」停在確認視窗（${c.waitingFor || "等待操作"}），要有人按了才會繼續`);
          log(`[回應檢查] ${c.id} 停在確認視窗，已通知使用者`);
        }
      }
      // 2、3. 訊息沒送到／送到了沒回應
      for (const m of rows()) {
        if (!["user", "agent"].includes(m.origin) || !/^(claude|codex|agy):/.test(m.target)) continue;
        if (m.origin === "agent" && !String(m.text).startsWith("❓")) continue; // 通知與回覆不期待回應
        if (["cancelled", "failed"].includes(m.status)) continue;
        const age = (now() - Date.parse(m.created_at)) / 60000;
        if (age > cfg.windowMinutes || Date.parse(m.created_at) < since) continue;
        const delivered = m.delivered_at && m.status === "delivered";
        const waited = delivered ? (now() - Date.parse(m.delivered_at)) / 60000 : age;
        if (waited < (delivered ? cfg.noReplyMinutes : cfg.undeliveredMinutes)) continue;
        const key = `${delivered ? "noreply" : "undelivered"}:${m.id}`;
        if (done(key)) continue;
        const c = convs.get(m.target);
        if (c?.state === "waiting" || active(c, cfg.undeliveredMinutes)) continue; // 確認視窗另有通知；忙著的長工作不吵
        if (!delivered && isDraining()) continue; // 平台等重啟中：訊息上已寫明原因，重啟後自動送
        if (delivered && await replied(m)) { mark(key, "replied"); continue; }
        const who = m.origin === "user" ? "使用者" : `「${m.source}」`;
        const problem = `${who}給「${nameOf(m.target)}」的訊息 #${m.id} 已 ${Math.floor(waited)} 分鐘${delivered ? "送達但沒有回應" : "還沒送到"}`;
        const quota = await quotaNotice(m.target);
        if (quota) {
          if (m.origin === "user") notifyUser(m.target, quota); else tell(m.source, `📢【不用回覆】訊息 #${m.id}：${quota}`);
          mark(key, "quota"); continue;
        }
        await askSteward(cfg, convs, key, m.target, problem);
      }
    } finally { running = false; }
  }
  return { check };
}
