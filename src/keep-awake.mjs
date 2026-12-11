// Mac：data/keep-awake 存在時，平台跑著就用系統內建的 caffeinate 擋住睡眠（只在接電源時有效，不改系統設定）。
import { spawn } from "node:child_process";
import fs from "node:fs";

export function createKeepAwake({ flag, platform = process.platform, pid = process.pid, run = spawn }) {
  let child = null;
  return {
    sync() {
      const want = platform === "darwin" && fs.existsSync(flag);
      if (want && !child) {
        const c = run("/usr/bin/caffeinate", ["-s", "-w", String(pid)], { stdio: "ignore" });
        const gone = () => { if (child === c) child = null; };
        c.on("exit", gone); c.on("error", gone);
        child = c;
      } else if (!want && child) { child.kill(); child = null; }
      return Boolean(child);
    },
  };
}
