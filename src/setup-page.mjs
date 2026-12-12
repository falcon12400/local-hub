// 首次設定頁（只在跑平台的電腦上開：http://127.0.0.1:8702/setup）。
// 檢查與動作都交給 scripts/setup.mjs 另開程序做，避免慢指令卡住平台；網頁只能指定固定的動作名稱。
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createSetupPage({ root, run = null, admin = null, plugins = null }) {
  const script = path.join(root, "scripts", "setup.mjs");
  const call = run || ((args) => new Promise((resolve) => execFile(process.execPath, [script, ...args], { cwd: root, timeout: 90000, windowsHide: true }, (err, out) => {
    try { resolve(JSON.parse(String(out).trim().split("\n").pop())); }
    catch { resolve({ ok: false, message: String(err?.message || out || "沒有回應").slice(0, 300) }); }
  })));
  const file = (name) => fs.readFileSync(path.join(root, "web", name), "utf8");
  return {
    async handle(req, res, url, { send, readBody }) {
      const p = url.pathname;
      if (req.method === "GET" && p === "/setup") { send(res, 200, file("setup.html"), "text/html; charset=utf-8"); return true; }
      if (req.method === "GET" && p === "/setup.js") { send(res, 200, file("setup.js"), "text/javascript; charset=utf-8"); return true; }
      if (req.method === "GET" && p === "/api/setup/update") { let state = {}; try { state = JSON.parse(fs.readFileSync(path.join(root, "data", "update-status.json"), "utf8")); } catch {} send(res, 200, state); return true; }
      if (req.method === "GET" && p === "/api/setup/status") { send(res, 200, await call(["--status"])); return true; }
      // 管理員：一鍵建立，或（進階）指定現有對話
      if (admin && req.method === "GET" && p === "/api/setup/conversations") { send(res, 200, { items: (await admin.listConversations()).filter((c) => !c.readOnly).map((c) => ({ id: c.id, title: c.title, provider: c.provider })) }); return true; }
      if (admin && req.method === "POST" && p === "/api/setup/steward") {
        const { id, create } = await readBody(req);
        if (create !== true && !(await admin.listConversations()).some((c) => c.id === id)) { send(res, 404, { ok: false, message: "沒有這個對話" }); return true; }
        const r = await admin.setSteward(create === true ? { create: true } : { id });
        if (!r.error) { if (create === true) await call(["--do", "claude-trust-close"]); send(res, 200, { ok: true, message: "管理員已設定好。" }); }
        // 只有工作資料夾本身沒信任才引導去按信任；其他資料夾的問題照原樣顯示
        else if (/not trusted/i.test(r.error) && !/added folder not trusted/i.test(r.error)) send(res, 200, { ok: false, needTrust: true, message: "Claude 要先由你同意信任工作資料夾。", detail: r.error });
        else send(res, 200, { ok: false, message: `沒有建立成功：${r.error}` });
        return true;
      }
      // 外掛：只有這個（跑平台的電腦上的）設定頁能安裝、啟用；對話裡的 AI 沒有別的啟用介面
      if (plugins && req.method === "GET" && p === "/api/setup/plugins") { send(res, 200, { items: plugins.list() }); return true; }
      if (plugins && req.method === "POST" && p.startsWith("/api/setup/plugins/")) {
        const b = await readBody(req), act = p.slice("/api/setup/plugins/".length);
        const r = act === "install" ? plugins.install(b.path) : act === "enable" ? plugins.enable(String(b.id || ""), b.hash) : act === "disable" ? plugins.disable(String(b.id || "")) : act === "remove" ? plugins.remove(String(b.id || "")) : act === "disable-all" ? plugins.disableAll() : { ok: false, message: "沒有這個動作" };
        send(res, 200, r); return true;
      }
      if (req.method === "POST" && p === "/api/setup/action") {
        const { action } = await readBody(req);
        if (!/^[a-z][a-z-]{1,30}$/.test(String(action || ""))) { send(res, 400, { ok: false, message: "沒有這個動作" }); return true; }
        send(res, 200, await call(["--do", action]));
        return true;
      }
      return false;
    },
  };
}
