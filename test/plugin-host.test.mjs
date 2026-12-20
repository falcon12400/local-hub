import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createPlugins } from "../src/plugins.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `phost-${n}-`));
const mk = (manifest, files = {}) => { const d = tmp("src"); fs.writeFileSync(path.join(d, "plugin.json"), JSON.stringify(manifest)); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeRes = () => { const r = { code: 0, body: null }; return [r, (res, code, body) => { r.code = code; r.body = body; }]; };
const req = (method, token) => ({ method, headers: { "x-plugin-token": token } });

test("jobs 要宣告合格才裝得進去", () => {
  const p = createPlugins({ dataDir: tmp("data") });
  assert.match(p.install(mk({ id: "bad-job", apiVersion: 1, name: "x", provides: { jobs: [{ id: "a", run: "nope.mjs", everySec: 60 }] } })).message, /run/);
  assert.match(p.install(mk({ id: "fast-job", apiVersion: 1, name: "x", provides: { jobs: [{ id: "a", run: "a.mjs", everySec: 5 }] } }, { "a.mjs": "" })).message, /everySec/);
  assert.match(p.install(mk({ id: "cap-bad", apiVersion: 1, name: "x", capabilities: ["files.write"] })).message, /能力/);
});

test("啟用的外掛才會跑，跑在獨立行程、只拿到自己的資料夾", async () => {
  const data = tmp("data"), logs = tmp("logs");
  const p = createPlugins({ dataDir: data });
  const src = mk({ id: "writer", apiVersion: 1, name: "寫檔", provides: { jobs: [{ id: "w", run: "w.mjs", everySec: 30 }] } },
    { "w.mjs": `import fs from "node:fs"; fs.writeFileSync(process.env.HUB_PLUGIN_DATA + "/ran.txt", process.env.HUB_PLUGIN_ID + "|" + (process.env.RELAY_KEY || "")); console.log("hi");` });
  assert.equal(p.install(src).ok, true);
  let t = 0;
  const host = createPluginHost({ plugins: p, dataDir: data, logsDir: logs, port: 1, core: {}, now: () => t });
  host.tick(); t = 10_000; host.tick(); await sleep(800);
  assert.equal(fs.existsSync(path.join(data, "plugin-data", "writer", "ran.txt")), false, "停用的不跑");
  p.enable("writer");
  host.tick(); t = 20_000; host.tick();
  for (let i = 0; i < 40 && !fs.existsSync(path.join(data, "plugin-data", "writer", "ran.txt")); i++) await sleep(100);
  assert.equal(fs.readFileSync(path.join(data, "plugin-data", "writer", "ran.txt"), "utf8"), "writer|", "不帶平台的金鑰等環境變數");
  await sleep(300);
  assert.match(fs.readFileSync(path.join(logs, "plugins", "writer.log"), "utf8"), /hi/);
});

test("連續失敗 5 次就暫停；安全模式完全不跑", async () => {
  const data = tmp("data"), logs = tmp("logs");
  const p = createPlugins({ dataDir: data });
  p.install(mk({ id: "crasher", apiVersion: 1, name: "壞", provides: { jobs: [{ id: "c", run: "c.mjs", everySec: 30 }] } }, { "c.mjs": "process.exit(3)" })); p.enable("crasher");
  let t = 0;
  const host = createPluginHost({ plugins: p, dataDir: data, logsDir: logs, port: 1, core: {}, now: () => t });
  host.tick();
  for (let i = 0; i < 6; i++) { t += 31_000; host.tick(); for (let k = 0; k < 30 && host.status()[0]?.running; k++) await sleep(100); }
  const st = host.status()[0];
  assert.equal(st.paused, true); assert.equal(st.fails, 5);
  const safe = createPluginHost({ plugins: createPlugins({ dataDir: data, safeMode: true }), dataDir: data, logsDir: logs, port: 1, core: {}, now: () => 1e9 });
  safe.tick(); safe.tick();
  assert.deepEqual(safe.status(), []);
});

test("外掛 API：要權杖、要啟用、只能用宣告過的能力", async () => {
  const data = tmp("data"), p = createPlugins({ dataDir: data });
  p.install(mk({ id: "reader", apiVersion: 1, name: "讀", capabilities: ["quota.read"] })); p.enable("reader");
  const sent = [];
  const host = createPluginHost({ plugins: p, dataDir: data, logsDir: tmp("logs"), port: 1, core: { quota: async () => ({ claude: { exhausted: false } }), conversations: () => [], send: (...a) => sent.push(a) } });
  const tok = host.tokenFor("reader");
  const u = (r) => new URL(`http://x/api/plugin/v1/${r}`);
  let [r, send] = fakeRes(); await host.handle(req("GET", "wrong"), {}, u("quota"), { send }); assert.equal(r.code, 401);
  [r, send] = fakeRes(); await host.handle(req("GET", tok), {}, u("quota"), { send }); assert.equal(r.code, 200); assert.equal(r.body.claude.exhausted, false);
  [r, send] = fakeRes(); await host.handle(req("GET", tok), {}, u("conversations"), { send }); assert.equal(r.code, 403);
  [r, send] = fakeRes(); await host.handle(req("POST", tok), {}, u("send"), { send, readBody: async () => ({ to: "claude:x", text: "hi" }) }); assert.equal(r.code, 403);
  assert.equal(sent.length, 0);
  p.disable("reader");
  [r, send] = fakeRes(); await host.handle(req("GET", tok), {}, u("quota"), { send }); assert.equal(r.code, 403, "停用後權杖失效");
});

test("官方外掛：額度恢復提醒（影子模式只記錄、不送）", async () => {
  let exhausted = true; const sent = [];
  const srv = http.createServer(async (rq, rs) => {
    let body = ""; for await (const c of rq) body += c;
    const j = (o) => { rs.writeHead(200, { "content-type": "application/json" }); rs.end(JSON.stringify(o)); };
    if (rq.url.endsWith("/quota")) return j({ claude: { exhausted }, codex: { exhausted: false }, antigravity: { exhausted: null } });
    if (rq.url.endsWith("/conversations")) return j({ items: [
      { id: "claude:a", provider: "claude", lastActivityAt: new Date().toISOString(), interrupted: true },
      { id: "claude:b", provider: "claude", lastActivityAt: new Date().toISOString(), interrupted: false },
      { id: "codex:c", provider: "codex", lastActivityAt: new Date().toISOString(), interrupted: true }] });
    if (rq.url.endsWith("/send")) { sent.push(JSON.parse(body)); return j({ ok: true }); }
    rs.writeHead(404); rs.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const home = tmp("pdata");
  const env = { ...process.env, HUB_API: `http://127.0.0.1:${srv.address().port}/api/plugin/v1`, HUB_PLUGIN_TOKEN: "t", HUB_PLUGIN_DATA: home };
  const { spawn } = await import("node:child_process");
  const run = () => new Promise((resolve) => { const c = spawn(process.execPath, [path.join(root, "plugins", "quota-resume", "index.mjs")], { env }); c.on("close", resolve); });
  assert.equal(await run(), 0);
  exhausted = false;
  assert.equal(await run(), 0);
  const lines = fs.readFileSync(path.join(home, "shadow.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.provider, l.live, l.targets]), [["claude", false, ["claude:a"]]]);
  assert.equal(sent.length, 0);
  srv.close();
});

test("官方外掛都通過檢查", () => {
  const p = createPlugins({ dataDir: tmp("data"), catalogDir: path.join(root, "plugins") });
  const c = p.catalog();
  assert.ok(c.some((x) => x.id === "quota-resume"));
  assert.equal(p.installOfficial("quota-resume").ok, true);
  assert.equal(p.list()[0].state, "disabled", "裝好一律停用");
});
