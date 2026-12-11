// node-pty（WinPTY 模式）的 p.kill() 只結束子程序，winpty-agent 和 conhost 常常留著（2026-11-26 實測每分鐘漏一個，
// 傍晚累計 130 個、約 2.5 GB）。這裡記下 agent 的 pid，kill 之後再確認它結束、沒結束就用 taskkill /T /F 收掉。
// 只收「自己開的」agent，不碰別人的（例如底下掛著 WINWORD 的）。
import { killTree } from "../platform.mjs";

export function ptyAgentPid(p) { try { return p?._agent?._pid || 0; } catch { return 0; } }

export function killPty(p, agentPid = ptyAgentPid(p)) {
  try { p.kill(); } catch {}
  if (!agentPid || process.platform !== "win32") return;
  setTimeout(() => {
    try { process.kill(agentPid, 0); } catch { return; } // 已經結束
    killTree(agentPid);
  }, 1500).unref?.();
}
