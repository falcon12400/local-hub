// 電腦操控核心：只提供看畫面、滑鼠、鍵盤；不擋任何動作（安全範圍見 ../SAFETY.md）。
// 保留：插件開關、急停、一次一個 AI 排隊、操作紀錄（打字只記長度與雜湊）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDriver } from "./driver.mjs";
import { createMacDriver } from "./driver-mac.mjs";
import { createLease } from "./lease.mjs";
import { blockedReason, dataDir as pluginData } from "./gate.mjs";

const redactText = (text, sha256) => { const t = String(text ?? ""); return { length: t.length, sha256: sha256(t).slice(0, 16) }; };

export const VERSION = "0.4.0";
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function createGateway({ log = () => {} } = {}) {
  const dataDir = pluginData;
  fs.mkdirSync(dataDir, { recursive: true });
  const stopFile = path.join(dataDir, "STOP");
  const auditFile = path.join(dataDir, "audit.jsonl");
  const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
  const leaseSeconds = Number(process.env.DESKTOP_GATEWAY_LEASE_SECONDS) || 60;
  const waitSeconds = Number(process.env.DESKTOP_GATEWAY_WAIT_SECONDS) || 30;
  const lease = createLease({ file: path.join(dataDir, "desktop-lease.json"), ttlMs: leaseSeconds * 1000, waitMs: waitSeconds * 1000 });
  const driver = process.platform === "darwin" ? createMacDriver() : createDriver({ log });

  // ---------- 金鑰 ----------
  function loadKeys() { try { return JSON.parse(fs.readFileSync(path.join(dataDir, "keys.json"), "utf8")); } catch { return {}; } }
  function keyNameOf(k) {
    k = String(k || "");
    if (!k) return null;
    for (const [name, v] of Object.entries(loadKeys())) {
      if (typeof v === "string" && v.length === k.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(k))) return name;
    }
    return null;
  }

  // ---------- 連線（session）：一個 AI 對話一個 ----------
  function newSession(key, transport, { id, clientName } = {}) {
    return { id: id || crypto.randomUUID(), keyName: keyNameOf(key), clientInfo: clientName ? { name: clientName } : null, transport, lastTree: new Map(), createdAt: Date.now(), lastSeen: Date.now() };
  }
  const ownerOf = (s) => ({ id: s.id, caller: s.keyName, client: s.clientInfo?.name || null, short: s.id.replace(/^(claude|codex|other):/, "").slice(0, 8) });
  const holderText = (h) => `${h.owner.caller || "?"}（對話 ${h.owner.short}）`;

  function audit(s, entry) {
    try { if (fs.statSync(auditFile).size > 5 * 1024 * 1024) fs.renameSync(auditFile, auditFile + ".1"); } catch {}
    fs.appendFileSync(auditFile, JSON.stringify({ at: new Date().toISOString(), caller: s.keyName || "（無效金鑰）", session: ownerOf(s).short, transport: s.transport, ...entry }) + "\n");
  }

  const serial = (s, fn) => { const p = (s.chain || Promise.resolve()).then(fn, fn); s.chain = p.catch(() => {}); return p; };
  class Deny extends Error {}

  function guardBasic(s) {
    const off = blockedReason();
    if (off) throw new Deny(off);
    if (fs.existsSync(stopFile)) throw new Deny("急停中（data\\STOP 存在），所有動作都已停止");
    if (!s.keyName) throw new Deny("金鑰無效或未設定，拒絕所有動作");
  }
  async function takeLease(s) {
    const r = await lease.acquire(ownerOf(s));
    if (!r.ok) throw new Deny(`電腦正被另一個 AI 使用中：${holderText(r.holder)}。已等 ${waitSeconds} 秒；對方閒置 ${leaseSeconds} 秒後會自動歸還，請稍後再試`);
    return r;
  }
  const leaseNote = (r) => (r.renewed ? "" : `\n（已借用電腦；其他 AI 要等。閒置 ${leaseSeconds} 秒自動歸還，做完請 release_desktop）`);
  const num = (v, name) => { const n = Number(v); if (v === undefined || v === "" || !Number.isFinite(n)) throw new Deny(`需要數字參數 ${name}`); return Math.round(n); };
  const winBrief = (w) => (w ? { windowId: w.windowId, process: w.process, title: String(w.title || "").slice(0, 80) } : null);

  // 有 windowId：先切到那個視窗；座標可以是視窗內座標（windowId＋x、y）或螢幕座標（只有 x、y）
  async function focusWindow(windowId) {
    const win = await driver.call("windowInfo", { windowId: num(windowId, "windowId") });
    await driver.call("focus", { windowId: win.windowId });
    return win;
  }

  // ---------- 工具 ----------
  const QUEUE = `滑鼠鍵盤動作會先「借用整台電腦」，其他 AI 要排隊；做完請呼叫 release_desktop（閒置 ${leaseSeconds} 秒也會自動歸還）。`;
  const TOOLS = [
    { name: "screenshot", description: "整個桌面截圖（所有螢幕）。座標就是螢幕座標，可直接用於 click、scroll、drag。也會告訴你目前前景視窗是哪個。", inputSchema: { type: "object", properties: {} } },
    { name: "list_windows", description: "列出所有可見的視窗：windowId、程式、標題、位置。", inputSchema: { type: "object", properties: {} } },
    { name: "capture_window", description: "只截一個視窗（windowId）。座標以視窗左上角為 (0,0)，搭配 click 的 windowId 使用。", inputSchema: { type: "object", properties: { windowId: { type: "number" } }, required: ["windowId"] } },
    { name: "read_ui_tree", description: "讀視窗的 UI Automation 元素樹（名稱、類型、值、位置），每個元素有 index，可傳給 click 的 elementIndex。", inputSchema: { type: "object", properties: { windowId: { type: "number" }, maxDepth: { type: "number" }, maxNodes: { type: "number" } }, required: ["windowId"] } },
    { name: "click", description: `點擊。三種指定方式：(1) 螢幕座標 x、y；(2) windowId＋視窗內座標 x、y；(3) windowId＋elementIndex（來自 read_ui_tree）。button：left（預設）／right／middle；double：true 為雙擊。${QUEUE}`, inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, windowId: { type: "number" }, elementIndex: { type: "number" }, button: { type: "string" }, double: { type: "boolean" } } } },
    { name: "scroll", description: `在 x、y（螢幕座標，或加 windowId 為視窗內座標）捲動滾輪。clicks：正數往上、負數往下。${QUEUE}`, inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, clicks: { type: "number" }, windowId: { type: "number" } }, required: ["x", "y", "clicks"] } },
    { name: "drag", description: `按住左鍵從 (x1,y1) 拖到 (x2,y2)（螢幕座標，或加 windowId 為視窗內座標）。${QUEUE}`, inputSchema: { type: "object", properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, windowId: { type: "number" } }, required: ["x1", "y1", "x2", "y2"] } },
    { name: "type_text", description: `輸入文字（Unicode，不經剪貼簿；打字期間暫時關閉輸入法；\\n 會按 Enter）。有 windowId 會先切到那個視窗，沒有就打在目前前景視窗。${QUEUE}`, inputSchema: { type: "object", properties: { text: { type: "string" }, windowId: { type: "number" } }, required: ["text"] } },
    { name: "press_keys", description: `按鍵或組合鍵，例如 enter、ctrl+s、alt+tab、win+d（Mac 用 cmd+s、cmd+tab）。有 windowId 會先切到那個視窗。${QUEUE}`, inputSchema: { type: "object", properties: { keys: { type: "string" }, windowId: { type: "number" } }, required: ["keys"] } },
    { name: "window_state", description: "查一個視窗的狀態（不動滑鼠）：minimized、maximized、foreground（是否在最前面）、visible、位置大小。最小化時 x、y 會是 -32000。", inputSchema: { type: "object", properties: { windowId: { type: "number" } }, required: ["windowId"] } },
    { name: "restore_window", description: `若最小化就還原；maximize=true 會最大化；foreground=true 會帶到最前面。不動滑鼠。帶不到前景（Windows 前景鎖）時回傳 foreground:false 與原因，視為失敗。回傳操作後的狀態。${QUEUE}`, inputSchema: { type: "object", properties: { windowId: { type: "number" }, foreground: { type: "boolean" }, maximize: { type: "boolean" } }, required: ["windowId"] } },
    { name: "release_desktop", description: "做完後歸還借用的電腦，讓其他 AI 可以操作。", inputSchema: { type: "object", properties: {} } },
  ];
  const ACTIONS = new Set(["click", "scroll", "drag", "type_text", "press_keys", "restore_window"]);
  const truthy = (v) => v === true || v === "true";

  async function callTool(s, name, args = {}) {
    if (name === "release_desktop") {
      const released = await lease.release(s.id);
      audit(s, { tool: name, decision: "allow", detail: { released } });
      return { content: [{ type: "text", text: released ? "已歸還電腦" : "目前沒有借用電腦" }] };
    }
    guardBasic(s);
    const holder = () => { const h = lease.current(); return !h ? "空著" : h.owner.id === s.id ? "由你借用中" : `被 ${holderText(h)} 借用中`; };

    if (name === "screenshot") {
      const r = await driver.call("screen");
      audit(s, { tool: name, decision: "allow", detail: { width: r.width, height: r.height, foreground: winBrief(r.foreground) } });
      return { content: [{ type: "image", data: r.png, mimeType: "image/png" }, { type: "text", text: `桌面 ${r.width}×${r.height}（左上角螢幕座標 ${r.left},${r.top}；截圖的 (0,0) 就是這個點）。前景視窗：${r.foreground ? `${r.foreground.title}（${r.foreground.process}，windowId ${r.foreground.windowId}）` : "無"}。電腦${holder()}` }] };
    }
    if (name === "list_windows") {
      const all = await driver.call("listWindows");
      const list = all.filter((w) => w.title && w.rect.width > 0 && w.rect.height > 0).map((w) => ({ windowId: w.windowId, process: w.process, pid: w.pid, title: w.title, x: w.rect.left, y: w.rect.top, width: w.rect.width, height: w.rect.height }));
      audit(s, { tool: name, decision: "allow", detail: { count: list.length } });
      return { content: [{ type: "text", text: JSON.stringify({ windows: list, desktop: holder() }, null, 1) }] };
    }
    if (name === "capture_window") {
      const win = await driver.call("windowInfo", { windowId: num(args.windowId, "windowId") });
      const r = await driver.call("capture", { windowId: win.windowId });
      audit(s, { tool: name, decision: "allow", window: winBrief(win) });
      return { content: [{ type: "image", data: r.png, mimeType: "image/png" }, { type: "text", text: `視窗 ${win.windowId}「${win.title}」（${win.process}）${r.width}×${r.height}，左上角螢幕座標 ${win.rect.left},${win.rect.top}` }] };
    }
    if (name === "read_ui_tree") {
      const win = await driver.call("windowInfo", { windowId: num(args.windowId, "windowId") });
      const t = await driver.call("tree", { windowId: win.windowId, maxDepth: Math.min(Number(args.maxDepth) || 12, 30), maxNodes: Math.min(Number(args.maxNodes) || 600, 3000) });
      s.lastTree.set(String(win.windowId), { nodes: t.nodes, at: Date.now() });
      audit(s, { tool: name, decision: "allow", window: winBrief(win), detail: { nodes: t.nodes.length } });
      const lines = t.nodes.map((n) => `${"  ".repeat(n.depth)}[${n.index}] ${n.type}${n.name ? ` "${n.name}"` : ""}${n.value ? ` = "${n.value}"` : ""}${n.isPassword ? " (密碼欄位)" : ""}${n.focused ? " (焦點)" : ""}${n.rect ? ` @${n.rect.x},${n.rect.y} ${n.rect.w}×${n.rect.h}` : ""}`);
      return { content: [{ type: "text", text: `視窗 ${win.windowId}「${win.title}」（${win.process}），共 ${t.nodes.length} 個元素${t.truncated ? "（已截斷）" : ""}\n` + lines.join("\n") }] };
    }

    if (name === "window_state") {
      const st = await driver.call("windowState", { windowId: num(args.windowId, "windowId") });
      audit(s, { tool: name, decision: "allow", window: winBrief(st) });
      return { content: [{ type: "text", text: JSON.stringify(st) }] };
    }

    // ---- 滑鼠鍵盤（與改變前景的動作）：先排隊 ----
    const l = await takeLease(s);
    if (name === "restore_window") {
      const want = { foreground: truthy(args.foreground), maximize: truthy(args.maximize) };
      const st = await driver.call("restoreWindow", { windowId: num(args.windowId, "windowId"), ...want });
      const failed = (want.foreground && !st.foreground) || st.minimized;
      audit(s, { tool: name, decision: failed ? "error" : "allow", window: winBrief(st), detail: { ...want, actions: st.actions, reason: st.foregroundFailReason || undefined } });
      const out = { windowId: st.windowId, title: st.title, process: st.process, pid: st.pid, minimized: st.minimized, maximized: st.maximized, foreground: st.foreground, visible: st.visible, x: st.x, y: st.y, width: st.width, height: st.height, actions: st.actions || [], ...(st.foregroundFailReason ? { reason: st.foregroundFailReason } : {}) };
      return { content: [{ type: "text", text: JSON.stringify(out) + (failed ? "" : leaseNote(l)) }], ...(failed ? { isError: true } : {}) };
    }
    // 把「視窗內座標」換成螢幕座標
    let win = null;
    const toScreen = (x, y) => (win ? [win.rect.left + x, win.rect.top + y] : [x, y]);
    if (args.windowId !== undefined && args.windowId !== null && args.windowId !== "") win = await focusWindow(args.windowId);

    if (name === "click") {
      let x, y, target = null;
      if (args.elementIndex !== undefined) {
        if (!win) throw new Deny("用 elementIndex 時要同時給 windowId");
        const tree = s.lastTree.get(String(win.windowId));
        if (!tree) throw new Deny("請先對這個視窗執行 read_ui_tree");
        target = tree.nodes[num(args.elementIndex, "elementIndex")];
        if (!target?.rect) throw new Deny("這個元素沒有位置，無法點擊");
        [x, y] = toScreen(target.rect.x + Math.floor(target.rect.w / 2), target.rect.y + Math.floor(target.rect.h / 2));
      } else [x, y] = toScreen(num(args.x, "x"), num(args.y, "y"));
      const button = ["right", "middle"].includes(args.button) ? args.button : "left";
      const count = args.double === true || args.double === "true" ? 2 : 1;
      await driver.call("clickAt", { x, y, button, count });
      audit(s, { tool: name, decision: "allow", window: winBrief(win), detail: { x, y, button, count, target: target ? { type: target.type } : undefined } });
      return { content: [{ type: "text", text: `已${count === 2 ? "雙擊" : button === "right" ? "按右鍵" : "點擊"}螢幕座標 (${x},${y})${target?.name ? `：${target.type}「${String(target.name).slice(0, 40)}」` : ""}${leaseNote(l)}` }] };
    }
    if (name === "scroll") {
      const [x, y] = toScreen(num(args.x, "x"), num(args.y, "y")); const clicks = num(args.clicks, "clicks");
      await driver.call("scrollAt", { x, y, clicks });
      audit(s, { tool: name, decision: "allow", window: winBrief(win), detail: { x, y, clicks } });
      return { content: [{ type: "text", text: `已在 (${x},${y}) 捲動 ${clicks}${leaseNote(l)}` }] };
    }
    if (name === "drag") {
      const [x1, y1] = toScreen(num(args.x1, "x1"), num(args.y1, "y1")); const [x2, y2] = toScreen(num(args.x2, "x2"), num(args.y2, "y2"));
      await driver.call("dragAt", { x1, y1, x2, y2 });
      audit(s, { tool: name, decision: "allow", window: winBrief(win), detail: { x1, y1, x2, y2 } });
      return { content: [{ type: "text", text: `已從 (${x1},${y1}) 拖到 (${x2},${y2})${leaseNote(l)}` }] };
    }
    if (name === "type_text") {
      const text = String(args.text ?? "");
      if (text.length > 5000) throw new Deny("一次最多 5000 字，請分段");
      const r = await driver.call("typeFg", { text });
      audit(s, { tool: name, decision: "allow", window: winBrief(r.foreground), detail: { text: redactText(text, sha256) } });
      return { content: [{ type: "text", text: `已在「${r.foreground?.title || "?"}」輸入 ${text.length} 個字${leaseNote(l)}` }] };
    }
    if (name === "press_keys") {
      const keys = String(args.keys || "").toLowerCase().replace(/\s+/g, "");
      if (!keys) throw new Deny("需要 keys，例如 enter、ctrl+s");
      const r = await driver.call("keysFg", { keys });
      audit(s, { tool: name, decision: "allow", window: winBrief(r.foreground), detail: { keys } });
      return { content: [{ type: "text", text: `已在「${r.foreground?.title || "?"}」按 ${keys}${leaseNote(l)}` }] };
    }
    throw new Deny(`不認得的工具：${name}`);
  }

  // ---------- MCP（JSON-RPC 2.0）：回傳回應物件；通知回傳 null ----------
  async function handleRpc(s, req) {
    const { id, method, params } = req || {};
    s.lastSeen = Date.now();
    const ok = (result) => (id === undefined ? null : { jsonrpc: "2.0", id, result });
    const fail = (code, message) => (id === undefined ? null : { jsonrpc: "2.0", id, error: { code, message } });
    try {
      if (method === "initialize") {
        s.clientInfo = params?.clientInfo || s.clientInfo;
        audit(s, { tool: "initialize", decision: s.keyName ? "allow" : "deny", detail: { client: s.clientInfo } });
        return ok({ protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desktop-gateway", version: VERSION } });
      }
      if (method?.startsWith("notifications/")) return null;
      if (method === "ping") return ok({});
      if (method === "tools/list") return ok({ tools: TOOLS });
      if (method === "tools/call") {
        const name = params?.name, args = params?.arguments || {};
        const run = () => callTool(s, name, args);
        try { return ok(await (ACTIONS.has(name) ? serial(s, run) : run())); }
        catch (e) {
          const denied = e instanceof Deny;
          audit(s, { tool: name, decision: denied ? "deny" : "error", reason: e.message, detail: name === "type_text" ? { text: redactText(args.text, sha256) } : { ...args, text: undefined } });
          return ok({ content: [{ type: "text", text: `${denied ? "已拒絕" : "錯誤"}：${e.message}` }], isError: true });
        }
      }
      return fail(-32601, `Method not found: ${method}`);
    } catch (e) { return fail(-32603, e.message); }
  }

  async function call(s, name, args = {}) {
    const res = await handleRpc(s, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return res.result;
  }
  async function closeSession(s) { try { await lease.release(s.id); } catch {} }

  return { newSession, handleRpc, closeSession, call, tools: () => TOOLS, keyNameOf, stop: () => driver.stop(), lease, info: () => ({ dataDir, leaseSeconds, waitSeconds, stopped: fs.existsSync(stopFile) }) };
}
