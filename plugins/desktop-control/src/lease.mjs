// 「借用整台電腦」的排隊鎖：一次只讓一個 AI 連線操作（點擊、打字、按鍵）。
// - 存成檔案（data\desktop-lease.json），所以 HTTP 常駐版和舊的 stdio 版混用時也會互相排隊。
// - 借用後每個動作都會延長；閒置超過 ttlMs 自動歸還；也可以主動 release。
// - 讀改寫用另一個 .mtx 檔當互斥（以 wx 建立，原子操作），避免兩個程序同時搶到。
import fs from "node:fs";

export function createLease({ file, ttlMs = 60000, waitMs = 30000, pollMs = 300, now = () => Date.now() }) {
  const mtx = file + ".mtx";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function read() { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
  function active() { const cur = read(); return cur && cur.expiresAt > now() ? cur : null; }

  async function withMutex(fn) {
    for (let i = 0; i < 100; i++) {
      try {
        const fd = fs.openSync(mtx, "wx"); fs.closeSync(fd);
        try { return fn(); } finally { try { fs.unlinkSync(mtx); } catch {} }
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try { if (now() - fs.statSync(mtx).mtimeMs > 3000) fs.unlinkSync(mtx); } catch {} // 殘留的互斥檔
        await sleep(20);
      }
    }
    throw new Error("排隊鎖忙碌，請再試一次");
  }

  // 只試一次：空著、過期、或本來就是自己 → 借到（並延長）
  function tryOnce(owner) {
    return withMutex(() => {
      const cur = active();
      if (cur && cur.owner.id !== owner.id) return { ok: false, holder: cur };
      const since = cur ? cur.since : new Date(now()).toISOString();
      const next = { owner, since, expiresAt: now() + ttlMs };
      fs.writeFileSync(file, JSON.stringify(next));
      return { ok: true, lease: next, renewed: !!cur };
    });
  }

  // 借不到就等，最多 waitMs
  async function acquire(owner, { wait = waitMs } = {}) {
    const deadline = now() + wait;
    let r = await tryOnce(owner);
    while (!r.ok && now() < deadline) { await sleep(pollMs); r = await tryOnce(owner); }
    return r;
  }

  function release(ownerId) {
    return withMutex(() => {
      const cur = read();
      if (cur && cur.owner.id === ownerId) { try { fs.unlinkSync(file); } catch {} return true; }
      return false;
    });
  }

  return { acquire, tryOnce, release, current: active, ttlMs };
}
