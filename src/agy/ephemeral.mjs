// Stateless, script-facing inference through the installed Antigravity CLI.
// The CLI does not expose a true no-history mode.  Each invocation is therefore
// marked hidden before its transcript can be catalogued and is deleted as soon
// as its result is collected.  No relay message or managed conversation is made.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn as nodeSpawn, execFileSync } from "node:child_process";
import { AGY_HOME, AGY_WORKDIR, agyModels, hideAgyConversation } from "./adapter.mjs";
import { findClaudeSync, workRoot, agyExePath } from "../platform.mjs";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
// A fixed image count defeats the main equipment-analysis use case: different
// class photos let the model compensate for perspective with child-scale cues.
// Bound resources by bytes instead; provider-side limits are still reported
// honestly rather than silently dropping reference photos.
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 100 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 4000;

const safeJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };
const asString = (value, limit) => typeof value === "string" && value.trim() && value.length <= limit ? value.trim() : null;
const now = () => new Date().toISOString();

function error(message, code = 400) {
  return Object.assign(new Error(message), { code });
}

function executable() {
  return agyExePath();
}

function inferModel(alias, list) {
  const ids = new Set(list.map((x) => x.id));
  if (ids.has(alias)) return alias;
  // EPHEMERAL_BACKEND=claude：fast／smart 別名改走 Claude（不吃 agy 額度）
  if (process.env.EPHEMERAL_BACKEND === "claude") {
    if (["fast", "cheap", "flash"].includes(alias)) return "claude-fast";
    if (["smart", "pro", "reasoning"].includes(alias)) return "claude-smart";
  }
  const find = (...patterns) => list.find((item) => patterns.some((pattern) => pattern.test(`${item.id} ${item.name}`)))?.id || null;
  if (["fast", "cheap", "flash"].includes(alias)) return find(/flash.*low/i, /flash/i, /carbon.*low/i, /low/i) || list[0]?.id || null;
  if (["smart", "pro", "reasoning"].includes(alias)) return find(/neon.*medium/i, /neon/i, /pro/i, /high/i) || list[0]?.id || null;
  return null;
}

function cleanId(id, { spawnProc = nodeSpawn, exe = executable() } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnProc(exe, ["conversations", "clean", "--yes", id], { windowsHide: true }); }
    catch { return resolve(false); }
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

function cliRun({ prompt, model, timeoutSeconds, imageDirs = [], spawnProc = nodeSpawn, exe = executable(), workdir = AGY_WORKDIR }) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", settled = false;
    // 只記階段時間，不含任何內容：spawnMs＝建立程序花的時間、firstOutputMs＝從啟動到第一個輸出位元組、cliMs＝整個 CLI 執行時間
    const t0 = Date.now();
    const timing = { spawnMs: null, firstOutputMs: null, cliMs: null, killedByPlatform: false, exitCode: null };
    const finish = (result) => { if (!settled) { settled = true; timing.cliMs = Date.now() - t0; resolve({ ...result, timing }); } };
    let child;
    try {
      fs.mkdirSync(workdir, { recursive: true });
      const addDirs = [...new Set(imageDirs)].flatMap((dir) => ["--add-dir", dir]);
      child = spawnProc(exe, ["--print", prompt, "--output-format", "json", "--print-timeout", `${timeoutSeconds}s`, "--model", model, "--sandbox", ...addDirs], { cwd: workdir, windowsHide: true });
      timing.spawnMs = Date.now() - t0;
    } catch (e) { return finish({ ok: false, error: `無法啟動 Antigravity：${e.message}` }); }
    const killTimer = setTimeout(() => { timing.killedByPlatform = true; try { child.kill(); } catch {} }, (timeoutSeconds + 5) * 1000);
    const firstOutput = () => { if (timing.firstOutputMs === null) timing.firstOutputMs = Date.now() - t0; };
    child.stdout.on("data", (chunk) => { firstOutput(); stdout += chunk; });
    child.stderr.on("data", (chunk) => { firstOutput(); stderr += chunk; });
    child.once("error", (e) => { clearTimeout(killTimer); finish({ ok: false, error: `Antigravity 執行失敗：${e.message}` }); });
    child.once("exit", (code) => {
      clearTimeout(killTimer);
      timing.exitCode = typeof code === "number" ? code : null;
      let result = null;
      try { result = JSON.parse(stdout.trim()); } catch {}
      if (code === 0 && result?.status === "SUCCESS" && typeof result.response === "string") {
        finish({ ok: true, text: result.response.trim(), conversationId: result.conversation_id || null, usage: result.usage || null });
      } else {
        finish({ ok: false, conversationId: result?.conversation_id || null, error: String(result?.error || stderr.trim() || stdout.trim() || `Antigravity 結束碼 ${code}`).slice(0, 500) });
      }
    });
  });
}

// ── 不吃 agy 額度的後端：claude -p（2026-12-04 使用者 #1447）──────────────────────────────
// 模型 id：claude-fast（Haiku）、claude-smart（Sonnet）；環境變數 EPHEMERAL_BACKEND=claude 讓 fast／smart 別名改走 Claude；
// agy 額度用完（錯誤含 quota／exhausted／rate limit／429）時自動改用 Claude 重跑一次。
// 不留對話：--no-session-persistence；只開 Read 工具＋圖片目錄白名單；在中性工作目錄執行。
export const CLAUDE_MODELS = [
  { id: "claude-fast", name: "Claude Haiku（claude -p，不吃 agy 額度）", cli: "haiku" },
  { id: "claude-smart", name: "Claude Sonnet（claude -p，不吃 agy 額度）", cli: "sonnet" },
];
const CLAUDE_WORKDIR = process.env.EPHEMERAL_CLAUDE_WORKDIR || path.join(workRoot(), "HubInbox", "ephemeral-claude");
const AGY_QUOTA_ERROR = /quota|exhaust|rate.?limit|\b429\b|out of (credits|capacity)|用完/i;
// 與 memory.mjs／conversations.mjs 相同：由 claude.cmd 的位置推出真正的 claude.exe（直接 spawn "claude" 在 Windows 找不到）
function claudeExecutable() {
  return process.env.CLAUDE_EXE || findClaudeSync() || "claude";
}
// 對話的記憶規則會讓模型在結尾加 📝／🏁 標記；這是給使用者的控制碼，不屬於推論答案。
const stripControlLines = (text) => String(text || "").split(/\r?\n/).filter((line) => !/^\s*(📝|🏁)/.test(line)).join("\n").trim();

function claudeRun({ prompt, model, timeoutSeconds, imageDirs = [], spawnProc = nodeSpawn, exe = claudeExecutable(), workdir = CLAUDE_WORKDIR }) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", settled = false;
    const t0 = Date.now();
    const timing = { spawnMs: null, firstOutputMs: null, cliMs: null, killedByPlatform: false, exitCode: null };
    const finish = (result) => { if (!settled) { settled = true; timing.cliMs = Date.now() - t0; resolve({ ...result, timing, backend: "claude" }); } };
    const cli = CLAUDE_MODELS.find((m) => m.id === model)?.cli || model;
    let child;
    try {
      fs.mkdirSync(workdir, { recursive: true });
      const addDirs = [...new Set(imageDirs)].flatMap((dir) => ["--add-dir", dir]);
      child = spawnProc(exe, ["-p", prompt, "--model", cli, "--output-format", "json", "--no-session-persistence", "--disable-slash-commands", "--allowedTools", "Read", "--disallowedTools", "Bash", "Edit", "Write", "WebFetch", "WebSearch", ...addDirs], { cwd: workdir, windowsHide: true, shell: false });
      timing.spawnMs = Date.now() - t0;
    } catch (e) { return finish({ ok: false, error: `無法啟動 Claude：${e.message}` }); }
    try { child.stdin?.end(); } catch {}
    const killTimer = setTimeout(() => { timing.killedByPlatform = true; try { child.kill(); } catch {} }, timeoutSeconds * 1000);
    const firstOutput = () => { if (timing.firstOutputMs === null) timing.firstOutputMs = Date.now() - t0; };
    child.stdout.on("data", (chunk) => { firstOutput(); stdout += chunk; });
    child.stderr.on("data", (chunk) => { firstOutput(); stderr += chunk; });
    child.once("error", (e) => { clearTimeout(killTimer); finish({ ok: false, error: `Claude 執行失敗：${e.message}` }); });
    child.once("exit", (code) => {
      clearTimeout(killTimer);
      timing.exitCode = typeof code === "number" ? code : null;
      let result = null;
      try { result = JSON.parse(stdout.trim()); } catch {}
      if (timing.killedByPlatform) return finish({ ok: false, error: `claude print timeout after ${timeoutSeconds}s; the response is partial` });
      if (code === 0 && result && !result.is_error && typeof result.result === "string") finish({ ok: true, text: stripControlLines(result.result), usage: result.usage || null });
      else finish({ ok: false, error: String(result?.result || result?.error || stderr.trim() || stdout.trim() || `Claude 結束碼 ${code}`).slice(0, 500) });
    });
  });
}

export function createEphemeralTasks({ dataDir, logsDir, models = agyModels, spawnProc = nodeSpawn, exe = executable(), roots, run = cliRun, claude = claudeRun, clock = Date.now, retryDelayMs = 3000 } = {}) {
  const configFile = path.join(dataDir, "ephemeral-task-roots.json");
  const auditFile = path.join(logsDir, "ephemeral-tasks.jsonl");
  const tasks = new Map();
  const withClaude = async () => [...await models(), ...CLAUDE_MODELS.map(({ id, name }) => ({ id, name }))];
  const configuredRoots = () => roots || safeJson(configFile, { roots: [] }).roots || [];

  function allowedPath(raw) {
    const source = asString(raw, 1000);
    if (!source || !path.isAbsolute(source)) throw error("圖片必須是允許目錄內的絕對路徑");
    let full;
    try { full = fs.realpathSync.native(source); } catch { throw error("找不到圖片檔案"); }
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw error("圖片路徑不是檔案");
    if (!IMAGE_EXTENSIONS.has(path.extname(full).toLowerCase())) throw error("只接受 PNG、JPG、WEBP 或 GIF 圖片");
    if (stat.size > MAX_IMAGE_BYTES) throw error("單張圖片不可超過 20 MB");
    const permitted = configuredRoots().some((root) => {
      try {
        const actualRoot = fs.realpathSync.native(String(root));
        return full === actualRoot || full.startsWith(actualRoot.endsWith(path.sep) ? actualRoot : actualRoot + path.sep);
      } catch { return false; }
    });
    if (!permitted) throw error("圖片不在已允許的暫時推論目錄內");
    return full;
  }

  async function validate(input) {
    const task = input?.task === undefined ? "general" : input.task;
    if (!["general", "faithful-prompt"].includes(task)) throw error("task 必須是 general 或 faithful-prompt");
    const prompt = asString(input?.prompt, 8000);
    if (!prompt) throw error("prompt 為必填，最多 8,000 字");
    const systemPrompt = input?.systemPrompt === undefined ? null : asString(input.systemPrompt, 4000);
    if (input?.systemPrompt !== undefined && !systemPrompt) throw error("systemPrompt 最多 4,000 字且不可為空");
    const images = input?.images === undefined ? [] : input.images;
    if (!Array.isArray(images)) throw error("images 必須是陣列");
    const safeImages = images.map(allowedPath);
    const totalImageBytes = safeImages.reduce((total, file) => total + fs.statSync(file).size, 0);
    if (totalImageBytes > MAX_TOTAL_IMAGE_BYTES) throw error("圖片總大小不可超過 100 MB");
    const context = input?.context === undefined ? null : input.context;
    if (context !== null && (!context || Array.isArray(context) || typeof context !== "object" || JSON.stringify(context).length > 4000)) throw error("context 必須是小於 4,000 字的物件");
    const temperature = input?.temperature === undefined ? 0.2 : Number(input.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) throw error("temperature 必須介於 0 至 1");
    const maxTokens = input?.maxTokens === undefined ? 2048 : Number(input.maxTokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 4000) throw error("maxTokens 必須介於 64 至 4,000");
    const requestedModel = String(input?.model || "fast").trim().toLowerCase();
    const list = await withClaude();
    const model = inferModel(requestedModel, list);
    if (!model) throw error("找不到指定模型；請使用 fast、smart，或 GET /api/v1/tasks/ephemeral/models 回傳的 id", 400);
    return { task, prompt, systemPrompt, images: safeImages, totalImageBytes, context, temperature, maxTokens, requestedModel, model };
  }

  function buildPrompt(input) {
    const context = input.context ? `\n工作脈絡（JSON）：\n${JSON.stringify(input.context)}` : "";
    const images = input.images.length ? `\n只讀參考圖片（必須先檢視實際畫面，再回答）：\n${input.images.map((p, i) => `${i + 1}. ${p}`).join("\n")}` : "";
    const system = input.systemPrompt ? `\n額外指示：\n${input.systemPrompt}` : "";
    const faithful = input.task === "faithful-prompt" ? "忠實提示詞模式：只描述實際看得到的器材、人物位置、動作和構圖；不可補造看不見的動作。" : "一般推論模式：準確、簡潔地完成任務。";
    return `你是 local-hub 的一次性無狀態推論工作者。${faithful}\n不建立計畫、不操作電腦、不寫檔、不回報工具步驟。只輸出給呼叫程式的最終文字答案。\n回答上限約 ${input.maxTokens} tokens；temperature 偏好 ${input.temperature}。${system}${context}${images}\n\n使用者任務：\n${input.prompt}`;
  }

  function audit(entry) {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.appendFileSync(auditFile, JSON.stringify(entry) + "\n");
  }

  async function execute(id, input, caller, timeoutSeconds) {
    const started = clock();
    const task = tasks.get(id);
    task.status = "running";
    let result;
    let retriedInvalidModel = false;
    let fellBackFrom = null;
    // 結果類型只有固定幾種，不含內容：ok／agy-print-timeout（CLI 自己的 --print-timeout 到了）／platform-kill（平台補殺）／cli-error／empty-output
    const timingFields = (outcome) => ({ outcome, timeoutSeconds, ...(retriedInvalidModel ? { retriedInvalidModel: true } : {}), ...(fellBackFrom ? { fallbackFrom: fellBackFrom } : {}), backend: result?.backend || (CLAUDE_MODELS.some((m) => m.id === input.model) ? "claude" : "agy"), timing: result?.timing ? { ...result.timing, totalMs: clock() - started } : undefined });
    try {
      const isClaude = CLAUDE_MODELS.some((m) => m.id === input.model);
      const attempt = () => (isClaude ? claude : run)({ prompt: buildPrompt(input), model: input.model, timeoutSeconds, imageDirs: input.images.map((file) => path.dirname(file)), spawnProc, ...(isClaude ? {} : { exe }) });
      result = await attempt();
      // agy 偶爾（2026-12-03 12:58 實例）暫時只回報部分模型可用而拒絕原本合法的模型；
      // 這是上游暫時狀態，不是 id 錯誤。只重試 1 次（唯讀推論，重送無副作用），仍失敗就照實回報。
      if (!result.ok && /invalid model selection/i.test(result.error || "") && retryDelayMs >= 0) {
        retriedInvalidModel = true;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        result = await attempt();
      }
      // agy 額度用完 → 自動改用 Claude 重跑一次（fast→haiku、其餘→sonnet）；稽核記錄標示 fallbackFrom
      if (!result.ok && !isClaude && AGY_QUOTA_ERROR.test(result.error || "") && !/timeout/i.test(result.error || "")) {
        fellBackFrom = input.model;
        const fallbackModel = /low|flash|hydrogen/i.test(input.model) || input.requestedModel === "fast" ? "claude-fast" : "claude-smart";
        input = { ...input, model: fallbackModel };
        result = await claude({ prompt: buildPrompt(input), model: fallbackModel, timeoutSeconds, imageDirs: input.images.map((file) => path.dirname(file)), spawnProc });
      }
      if (result.conversationId) hideAgyConversation(result.conversationId);
      if (!result.ok) throw error(result.error || "推論失敗", 502);
      const text = String(result.text || "").trim().slice(0, MAX_OUTPUT_CHARS);
      if (!text) throw error("模型沒有回傳文字", 502);
      task.status = "completed";
      task.result = { ok: true, text, model: input.model, usage: result.usage || null, durationMs: clock() - started };
      audit({ at: now(), caller, task: input.task, model: input.model, imageCount: input.images.length, promptChars: input.prompt.length, outputChars: text.length, durationMs: task.result.durationMs, ok: true, ...timingFields("ok") });
    } catch (e) {
      task.status = "failed";
      task.error = e.message || "推論失敗";
      task.code = e.code || 502;
      audit({ at: now(), caller, task: input.task, model: input.model, imageCount: input.images.length, promptChars: input.prompt.length, durationMs: clock() - started, ok: false, error: task.error.slice(0, 200), ...timingFields(result?.timing?.killedByPlatform ? "platform-kill" : /print timeout/i.test(task.error) ? "agy-print-timeout" : /沒有回傳文字/.test(task.error) ? "empty-output" : "cli-error") });
    } finally {
      if (result?.conversationId) await cleanId(result.conversationId, { spawnProc, exe });
      task.finishedAt = now();
      // Keep recent task lookups available without making a durable conversation.
      if (tasks.size > 200) for (const [oldId, old] of tasks) { if (old.finishedAt && oldId !== id) { tasks.delete(oldId); break; } }
    }
    return task;
  }

  async function submit(body, { caller = "api", sync = true, timeoutSeconds } = {}) {
    const input = await validate(body);
    const cleanCaller = asString(caller, 80) || "api";
    // More references legitimately take longer to inspect.  This is a timeout
    // budget, not a batch cap; callers may still explicitly request 5–300 sec.
    const inferredTimeout = sync ? Math.min(120, 30 + Math.ceil(input.images.length / 4) * 10) : Math.min(300, 120 + Math.ceil(input.images.length / 4) * 10);
    const seconds = Number(timeoutSeconds ?? body?.timeoutSeconds ?? inferredTimeout);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) throw error("timeoutSeconds 必須介於 5 至 300");
    const id = crypto.randomUUID();
    const task = { id, status: "queued", createdAt: now(), model: input.model };
    tasks.set(id, task);
    const pending = execute(id, input, cleanCaller, seconds);
    if (!sync) return { code: 202, body: { taskId: id, status: "queued", model: input.model } };
    const completed = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, seconds * 1000, null))]);
    if (!completed) return { code: 504, body: { taskId: id, status: "running", error: "同步等待逾時；可用 taskId 輪詢結果" } };
    return completed.status === "completed" ? { code: 200, body: completed.result } : { code: completed.code || 502, body: { ok: false, error: completed.error, taskId: id } };
  }

  function get(id) {
    const task = tasks.get(String(id));
    if (!task) return null;
    if (task.status === "completed") return { taskId: task.id, status: task.status, ...task.result, finishedAt: task.finishedAt };
    return { taskId: task.id, status: task.status, model: task.model, error: task.error, finishedAt: task.finishedAt };
  }

  return { submit, get, models: async () => ({ items: await withClaude() }), allowedRoots: configuredRoots };
}
