// GitHub 上有沒有比正在跑的版本新的正式版（#4882）。
// 只讀：用 git ls-remote 看 origin 的 vX.Y.Z tag，不抓檔、不改倉庫；一律非同步，不卡主執行緒。
import { execFile } from "node:child_process";
import { githubRepoOf, readCurrent } from "../versions.mjs";

const TAG = /v(\d+)\.(\d+)\.(\d+)$/;
const parts = (t) => TAG.exec(t).slice(1).map(Number);
export const compareTags = (a, b) => { const x = parts(a), y = parts(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
export const newestTag = (lsRemote) => lsRemote.split(/\r?\n/).map((l) => /refs\/tags\/(v\d+\.\d+\.\d+)(\^\{\})?$/.exec(l)?.[1]).filter(Boolean).sort(compareTags).at(-1) || null;

const run = (args) => new Promise((resolve, reject) => execFile("git", args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (e, out) => (e ? reject(e) : resolve(out.trim()))));

export function createUpdateCheck({ home, ttlMs = 6 * 3600_000, git = run, isGithub = () => !!githubRepoOf(home), runningRef = () => readCurrent(home)?.id || "HEAD", now = Date.now }) {
  let value = { current: null, latest: null, available: false }, at = null, pending = null;
  async function refresh() {
    try {
      if (!isGithub()) return;
      const current = await git(["-C", home, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", runningRef()]);
      const latest = newestTag(await git(["-C", home, "ls-remote", "--tags", "origin"]));
      value = { current, latest, available: !!latest && TAG.test(current) && compareTags(latest, current) > 0 };
    } catch {} // 沒網路、沒有 git、沒有 tag：保留上次結果，下個週期再查
    finally { at = now(); pending = null; }
  }
  // 過期就在背景重查；回傳手上的結果，不讓請求等網路
  return function get() {
    if (!pending && (at === null || now() - at >= ttlMs)) pending = refresh();
    return { ...value, settled: pending };
  };
}
