// 啟動輔助：檢查伺服器是否健康，沒有就在背景啟動（不開視窗），輸出寫到 logs\server.log。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PORT ?? 8702);

export async function api(method, p) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: method === "POST" ? { "X-Requested-With": "local-hub" } : {}, signal: AbortSignal.timeout(5000) });
    return await r.json();
  } catch (e) { return { error: `連不到 local-hub（${e.message}）` }; }
}

export async function health() {
  const h = await api("GET", "/api/health");
  return h && h.ok && h.module === "local-hub" ? h : null;
}

export async function ensureRunning(root) {
  const h = await health();
  if (h) return { alreadyRunning: true, pid: h.pid, startedAt: h.startedAt };
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  const logFile = path.join(root, "logs", "server.log");
  try { if (fs.statSync(logFile).size > 1024 * 1024) fs.renameSync(logFile, logFile + ".1"); } catch {}
  const fd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [path.join(root, "src", "server.mjs")], { cwd: root, detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
  child.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const ok = await health();
    if (ok) return { started: true, pid: ok.pid };
  }
  return { error: "啟動後 10 秒內健康檢查沒有回應，請看 logs\server.log" };
}
