// Codex 的壓縮 rollout（.jsonl.zst）：解壓縮成快取純文字檔後，平台才能讀歷史（2026-12-14 使用者 #2989，Mac 上 47 個對話是壓縮檔）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { plainRollout, isCompressed } from "../src/codex/rollout-file.mjs";

const lines = [{ type: "session_meta", payload: { id: "x" } }, { type: "event_msg", payload: { type: "user_message", message: "你好" } }].map((o) => JSON.stringify(o)).join("\n") + "\n";
test("純文字 .jsonl 原樣回傳；.jsonl.zst 解壓縮成快取檔且內容一致", { skip: typeof zlib.zstdCompressSync !== "function" && "此 Node 沒有內建 zstd" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zst-")), cache = path.join(dir, "cache");
  const plain = path.join(dir, "rollout-2026-01-01T00-00-00-019b6ff9-cdf1-7352-a340-7318afffcc1e.jsonl");
  fs.writeFileSync(plain, lines);
  assert.equal(plainRollout(plain, cache), plain);
  const zst = plain + ".zst"; fs.writeFileSync(zst, zlib.zstdCompressSync(Buffer.from(lines)));
  assert.ok(isCompressed(zst) && !isCompressed(plain));
  const out = plainRollout(zst, cache);
  assert.ok(out.startsWith(cache) && out.endsWith(".jsonl"));
  assert.equal(fs.readFileSync(out, "utf8"), lines);
  assert.equal(plainRollout(zst, cache), out, "沒變就重用快取");
  // 檔案內容變了（大小不同）：重做，舊快取清掉
  const lines2 = lines + JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "嗨" } }) + "\n";
  fs.writeFileSync(zst, zlib.zstdCompressSync(Buffer.from(lines2)));
  const out2 = plainRollout(zst, cache);
  assert.notEqual(out2, out); assert.equal(fs.readFileSync(out2, "utf8"), lines2); assert.ok(!fs.existsSync(out));
});
test("壞掉的壓縮檔回 null，不丟例外", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zst-")); const f = path.join(dir, "rollout-x.jsonl.zst"); fs.writeFileSync(f, "not zstd");
  assert.equal(plainRollout(f, path.join(dir, "c")), null);
});
