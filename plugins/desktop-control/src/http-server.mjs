#!/usr/bin/env node
// desktop-gateway（HTTP 共用版）：整台電腦只跑一份。dg.mjs 發現它沒在跑就會叫起來，之後一直開著（不自動結束、不需要排程）。
// AI 平常用 dg.mjs 呼叫（POST /call）；也保留 MCP Streamable HTTP（/mcp）。
// - 只聽 127.0.0.1:8714；檢查 Host（防 DNS rebinding）；帶 Origin 的瀏覽器請求一律拒絕。
// - 金鑰：Authorization: Bearer <金鑰>（對應 data\keys.json），每個請求都檢查，且要和建立連線時同一把。
// - 連線：initialize 時發 Mcp-Session-Id；之後的請求都要帶。DELETE 或閒置 30 分鐘就結束連線並歸還借用的電腦。
// - 排隊：點擊、打字、按鍵要先借用整台電腦（見 core.mjs、lease.mjs）。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createGateway, VERSION } from "./core.mjs";
import { dataDir } from "./gate.mjs";

const PORT = Number(process.env.DESKTOP_GATEWAY_PORT) || 8714;
const IDLE_MS = 30 * 60 * 1000;
const logDir = path.join(dataDir, "logs");
fs.mkdirSync(logDir, { recursive: true });
const log = (m) => { const line = `[${new Date().toISOString()}] ${m}\n`; process.stderr.write(line); try { fs.appendFileSync(path.join(logDir, "http-server.log"), line); } catch {} };

const gw = createGateway({ log });
const sessions = new Map(); // Mcp-Session-Id → session
const callSessions = new Map(); // owner（claude:<對話ID>…）→ session（簡易 API 用）
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const startedAt = new Date().toISOString();

function send(res, status, body, headers = {}) {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(data);
}
const bearer = (req) => { const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || "")); return m ? m[1] : ""; };
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) return send(res, 421, { error: "host not allowed" });
    if (req.headers.origin) return send(res, 403, { error: "browser requests not allowed" });
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

    if (url.pathname === "/health" && req.method === "GET") {
      const h = gw.lease.current();
      return send(res, 200, { ok: true, module: "desktop-gateway", version: VERSION, pid: process.pid, startedAt, sessions: sessions.size, stopped: gw.info().stopped, desktop: h ? { caller: h.owner.caller, client: h.owner.client, session: h.owner.short, since: h.since } : null });
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/call") return send(res, 404, { error: "not found" });

    const keyName = gw.keyNameOf(bearer(req));
    if (!keyName) return send(res, 401, { error: "invalid or missing key" }, { "WWW-Authenticate": "Bearer" });

    // 簡易 API（dg.mjs 用）：POST /call { owner: "claude:<對話ID>", client, tool, args }
    // owner 固定代表同一個對話，所以每次呼叫都是新程序，排隊鎖與 read_ui_tree 的結果仍然接得上
    if (url.pathname === "/call") {
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { Allow: "POST" });
      let b; try { b = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: "bad json" }); }
      if (!/^(claude|codex|other):[A-Za-z0-9_-]{4,80}$/.test(String(b.owner || ""))) return send(res, 400, { error: "owner 格式：claude:<對話ID>、codex:<thread ID> 或 other:<名稱>" });
      let s = callSessions.get(b.owner);
      if (s && s.keyName !== keyName) return send(res, 403, { error: "key does not match owner" });
      if (!s) { s = gw.newSession(bearer(req), "cli", { id: b.owner, clientName: String(b.client || "dg-cli").slice(0, 40) }); callSessions.set(b.owner, s); }
      s.lastSeen = Date.now();
      return send(res, 200, await gw.call(s, String(b.tool || ""), b.args || {}));
    }
    const sid = req.headers["mcp-session-id"];

    if (req.method === "GET") return send(res, 405, { error: "SSE stream not supported" }, { Allow: "POST, DELETE" });
    if (req.method === "DELETE") {
      const s = sid && sessions.get(sid);
      if (!s || s.keyName !== keyName) return send(res, 404, { error: "unknown session" });
      sessions.delete(sid); await gw.closeSession(s);
      return send(res, 200, { ok: true });
    }
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { Allow: "POST, DELETE" });

    let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    const msgs = Array.isArray(body) ? body : [body];
    const isInit = msgs.some((m) => m?.method === "initialize");

    let s;
    if (isInit) {
      s = gw.newSession(bearer(req), "http");
      sessions.set(s.id, s);
      log(`新連線 ${s.id.slice(0, 8)} 呼叫者=${keyName}`);
    } else {
      s = sid && sessions.get(sid);
      if (!s) return send(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found; re-initialize" } });
      if (s.keyName !== keyName) return send(res, 403, { error: "key does not match session" });
    }

    const out = [];
    for (const m of msgs) { const r = await gw.handleRpc(s, m); if (r) out.push(r); }
    const headers = isInit ? { "Mcp-Session-Id": s.id } : {};
    if (!out.length) { res.writeHead(202, headers); return res.end(); }
    return send(res, 200, Array.isArray(body) ? out : out[0], headers);
  } catch (e) {
    log(`請求錯誤：${e.message}`);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

// 閒置太久的連線：結束並歸還電腦
setInterval(async () => {
  for (const [id, s] of sessions) if (Date.now() - s.lastSeen > IDLE_MS) { sessions.delete(id); await gw.closeSession(s); log(`連線閒置結束 ${id.slice(0, 8)}`); }
  for (const [id, s] of callSessions) if (Date.now() - s.lastSeen > IDLE_MS) { callSessions.delete(id); await gw.closeSession(s); }
}, 60000).unref();

server.on("error", (e) => { log(`無法啟動：${e.message}`); process.exit(e.code === "EADDRINUSE" ? 0 : 1); });
server.listen(PORT, "127.0.0.1", () => log(`HTTP 共用版啟動 pid=${process.pid} http://127.0.0.1:${PORT}/mcp 急停=${gw.info().stopped ? "是" : "否"}`));
const shutdown = async () => { for (const s of sessions.values()) await gw.closeSession(s); gw.stop(); process.exit(0); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
