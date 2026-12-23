// 網頁版訊息近期快取（2026-12-23 使用者 #4574～#4576、#4579，待決策 #186）：
// 打開對話先讀瀏覽器 IndexedDB 裡存的訊息，再只向主機補新的；當 App 版的範本。
// 結構：
//   items：主鍵 [c, seq]（同一對話連續存放、依 seq 排好）→ 取最新 N 則＝反向範圍讀取；刪舊段落＝主鍵範圍刪除，不掃全表。
//   meta ：主鍵 c，記 bytes、maxSeq、hasOlder、lastOpened（索引）→ 超過上限時挑最久沒開的對話。
//   kv   ：timelineVersion（平台索引版本，變了代表 seq 會重排 → 整份清掉）。
// 任何錯誤都安靜放棄（快取壞掉就照舊走網路），不影響原本流程。
(function () {
  const DB = "local-hub-msgs", VER = 1;
  const LIMIT_BYTES = 30 * 1024 * 1024, TARGET = 0.8; // 上限 30 MB，超過就刪到 80%
  let dbp = null;
  const req = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const done = (tx) => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });
  function open() {
    if (dbp) return dbp;
    if (!globalThis.indexedDB) return (dbp = Promise.reject(new Error("no indexedDB")));
    dbp = new Promise((ok, no) => {
      const r = indexedDB.open(DB, VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("items")) d.createObjectStore("items", { keyPath: ["c", "seq"] });
        if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta", { keyPath: "c" }).createIndex("lastOpened", "lastOpened");
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      };
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
    dbp.catch(() => {});
    return dbp;
  }
  const sizeOf = (it) => { try { return JSON.stringify(it).length * 2; } catch { return 1024; } };
  const range = (c, from = -Infinity, to = Infinity) => IDBKeyRange.bound([c, from], [c, to]);

  // 最新 n 則（依 seq 由小到大）＋ meta；沒有就回 null
  async function load(c, n = 80) {
    try {
      const d = await open();
      const tx = d.transaction(["items", "meta"], "readonly");
      const meta = await req(tx.objectStore("meta").get(c));
      if (!meta) return null;
      const items = [];
      await new Promise((ok, no) => {
        const cur = tx.objectStore("items").openCursor(range(c), "prev");
        cur.onsuccess = () => { const x = cur.result; if (!x || items.length >= n) return ok(); items.push(x.value.item); x.continue(); };
        cur.onerror = () => no(cur.error);
      });
      items.reverse();
      return items.length ? { items, hasOlder: !!meta.hasOlder || items.length >= n } : null;
    } catch { return null; }
  }

  // seq 之前的 n 則（往上捲時先讀本機）
  async function before(c, seq, n = 80) {
    try {
      const d = await open();
      const tx = d.transaction("items", "readonly");
      const items = [];
      await new Promise((ok, no) => {
        const cur = tx.objectStore("items").openCursor(range(c, -Infinity, seq - 1e-9), "prev");
        cur.onsuccess = () => { const x = cur.result; if (!x || items.length >= n) return ok(); items.push(x.value.item); x.continue(); };
        cur.onerror = () => no(cur.error);
      });
      return items.reverse();
    } catch { return []; }
  }

  // 存入（同 seq 直接覆蓋，revision 已由呼叫端合併好）；opened=true 時更新最後打開時間
  async function put(c, items, { hasOlder, opened = false, replace = false } = {}) {
    if (!items?.length && hasOlder === undefined && !opened) return;
    try {
      const d = await open();
      const tx = d.transaction(["items", "meta"], "readwrite");
      const st = tx.objectStore("items"), ms = tx.objectStore("meta");
      let meta = (await req(ms.get(c))) || { c, bytes: 0, maxSeq: 0, hasOlder: false, lastOpened: 0 };
      if (replace) { st.delete(range(c)); meta = { ...meta, bytes: 0, maxSeq: 0 }; } // 中間有缺：舊段落整個換掉，避免畫面出現斷層
      for (const it of items || []) {
        if (!Number.isFinite(Number(it?.seq))) continue;
        const old = await req(st.get([c, it.seq]));
        const b = sizeOf(it);
        meta.bytes += b - (old?.bytes || 0);
        meta.maxSeq = Math.max(meta.maxSeq, it.seq);
        st.put({ c, seq: it.seq, bytes: b, item: it });
      }
      if (hasOlder !== undefined) meta.hasOlder = !!hasOlder;
      if (opened) meta.lastOpened = Date.now();
      ms.put(meta);
      await done(tx);
      trim().catch(() => {});
    } catch {}
  }

  // 超過上限：第一輪從最久沒打開的對話開始，只留每個對話最新 50 則；還不夠，第二輪整個刪掉最久沒開的對話（最近打開的那個不刪）
  let trimming = null;
  async function trimConv(d, m, whole) {
    const tx = d.transaction(["items", "meta"], "readwrite");
    const st = tx.objectStore("items");
    let cut = Infinity;
    if (!whole) {
      const keys = [];
      await new Promise((ok) => { const cur = st.openKeyCursor(range(m.c), "prev"); cur.onsuccess = () => { const x = cur.result; if (!x || keys.length >= 50) return ok(); keys.push(x.key[1]); x.continue(); }; cur.onerror = () => ok(); });
      if (keys.length < 50) { tx.abort(); return 0; }
      cut = keys.at(-1) - 1e-9;
    }
    let freed = 0;
    await new Promise((ok) => { const cur = st.openCursor(range(m.c, -Infinity, cut)); cur.onsuccess = () => { const x = cur.result; if (!x) return ok(); freed += x.value.bytes || 0; x.continue(); }; cur.onerror = () => ok(); });
    st.delete(range(m.c, -Infinity, cut));
    if (whole) tx.objectStore("meta").delete(m.c); else tx.objectStore("meta").put({ ...m, bytes: Math.max(0, (m.bytes || 0) - freed), hasOlder: true });
    await done(tx);
    m.bytes = Math.max(0, (m.bytes || 0) - freed);
    return freed;
  }
  function trim() { return trimming || (trimming = trimNow().finally(() => { trimming = false; })); }
  async function trimNow() {
    try {
      const d = await open();
      const all = await req(d.transaction("meta").objectStore("meta").getAll());
      let total = all.reduce((s, m) => s + (m.bytes || 0), 0);
      if (total <= LIMIT_BYTES) return;
      all.sort((a, b) => (a.lastOpened || 0) - (b.lastOpened || 0));
      for (const m of all) { if (total <= LIMIT_BYTES * TARGET) break; total -= await trimConv(d, m, false); }
      for (const m of all.slice(0, -1)) { if (total <= LIMIT_BYTES * TARGET) break; total -= await trimConv(d, m, true); }
    } catch {}
  }

  // 平台索引版本：變了就整份清掉（seq 會重排）
  async function checkVersion(v) {
    if (v == null) return false;
    try {
      const d = await open();
      const cur = await req(d.transaction("kv").objectStore("kv").get("timelineVersion"));
      if (cur === String(v)) return false;
      const tx = d.transaction(["items", "meta", "kv"], "readwrite");
      if (cur != null) { tx.objectStore("items").clear(); tx.objectStore("meta").clear(); }
      tx.objectStore("kv").put(String(v), "timelineVersion");
      await done(tx);
      return cur != null;
    } catch { return false; }
  }

  async function clearAll() {
    try { const d = await open(); const tx = d.transaction(["items", "meta", "kv"], "readwrite"); for (const n of ["items", "meta", "kv"]) tx.objectStore(n).clear(); await done(tx); } catch {}
  }
  async function stats() {
    try { const d = await open(); const all = await req(d.transaction("meta").objectStore("meta").getAll()); return { conversations: all.length, bytes: all.reduce((s, m) => s + (m.bytes || 0), 0), limit: LIMIT_BYTES }; } catch { return null; }
  }

  async function metaOf(c) { try { const d = await open(); return (await req(d.transaction("meta").objectStore("meta").get(c))) || null; } catch { return null; } }
  globalThis.LocalHubMsgCache = { load, before, put, checkVersion, clearAll, stats, trim, metaOf, LIMIT_BYTES };
})();
