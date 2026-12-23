// Hugging Face gated 同意（使用者 #4248）：假的 CLI，不碰真的 Chrome／HF。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBrowserService } from "../src/browser/service.mjs";
import { hfDecide } from "../src/browser/hf-gate.mjs";

const st = (o = {}) => ({ url: "https://huggingface.co/a/b", login: false, granted: false, pending: false, gated: true, forms: [{ action: "/a/b/ask-access", fields: [], buttons: ["Agree and access repository"] }], ...o });

test("hfDecide：登入、已開通、審核中、要填欄位、按鈕不唯一、可以按", () => {
  assert.equal(hfDecide(st({ login: true })).status, "login-required");
  assert.equal(hfDecide(st({ granted: true })).status, "already");
  assert.equal(hfDecide(st({ pending: true })).status, "needs-user");
  assert.equal(hfDecide(st({ forms: [{ action: "x", fields: [{ type: "text", name: "company" }], buttons: ["Agree and access repository"] }] })).status, "needs-user");
  assert.equal(hfDecide(st({ forms: [{ action: "x", fields: [], buttons: ["Agree and access repository", "Agree and access"] }] })).status, "needs-user");
  assert.equal(hfDecide(st({ forms: [], gated: false })).status, "already");
  assert.equal(hfDecide(st()).status, "click");
});

// 狀態 → 假的無障礙快照樹
const treeOf = (s) => ({ id: "root", role: "RootWebArea", name: "page", url: s.url, children: [
  ...(s.login ? [{ id: "l", role: "link", name: "Log In" }] : [{ id: "u", role: "link", name: "Settings" }]),
  { id: "q", role: "textbox", name: "Search models, datasets, users..." },
  ...(s.granted ? [{ id: "g", role: "StaticText", name: "Gated model: You have been granted access to this model" }] : []),
  ...(s.pending ? [{ id: "p", role: "StaticText", name: "Your request to access this repo has been sent and is awaiting review" }] : []),
  ...(s.forms || []).map((f, k) => ({ id: "f" + k, role: "form", name: "", children: [
    ...f.fields.map((x, n) => ({ id: `fld${k}-${n}`, role: "textbox", name: x.name })),
    ...f.buttons.map((b, n) => ({ id: k === 0 && n === 0 ? "agree-1" : `b${k}-${n}`, role: "button", name: b })),
  ] })),
] });
const mk = (decision, pageState) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-hf-"));
  const calls = []; let pages = [{ id: 1, url: "https://mine.example/" }]; let cur = null; const clicked = new Set();
  const runCli = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "list_pages") return { pages: pages.map((p) => ({ ...p })) };
    if (args[0] === "new_page") { pages.push({ id: 2, url: args[1] }); cur = args[1]; return {}; }
    if (args[0] === "close_page") { pages = pages.filter((p) => String(p.id) !== args[1]); return {}; }
    if (args[0] === "navigate_page") { cur = args[args.indexOf("--url") + 1]; return {}; }
    if (args[0] === "select_page") return {};
    assert.notEqual(args[0], "evaluate_script", "daemon 關閉 evaluate_script，不能用");
    if (args[0] === "take_snapshot") { const repo = cur.replace("https://huggingface.co/", ""); return { snapshot: treeOf(clicked.has(repo) ? st({ url: cur, granted: true, forms: [] }) : pageState(repo, cur)) }; }
    if (args[0] === "click") { assert.equal(args[2], "agree-1"); clicked.add(cur.replace("https://huggingface.co/", "")); return {}; }
    return {};
  };
  const svc = createBrowserService({ dataDir: dir, logsDir: dir, runCli, runStatus: async () => ({ running: true, args: ["--auto-connect"] }), pageWaitMs: 5, hfPaceMs: 0, getDecision: (id) => (id === 7 ? decision : null) });
  return { svc, calls, clicked };
};
const approved = { id: 7, status: "done", answer: "同意", answeredBy: "Pixel", title: "要不要同意這些模型的授權？", body: "清單：org/one、org/two、org/form、org/done", options: ["同意", "先不要"] };

test("驗證：沒有待決策、未回答、回答不是同意、repo 不在清單、格式錯 → 400，且不開分頁", async () => {
  const m = mk(approved, () => st());
  const sub = (payload) => m.svc.submit({ owner: "claude:x", type: "hf-gate-accept", payload }).code;
  assert.equal(sub({ repos: ["org/one"] }), 400);
  assert.equal(sub({ repos: ["org/one"], approvedDecisionId: 8 }), 400);
  assert.equal(mk({ ...approved, status: "waiting-user", answer: null }, () => st()).svc.submit({ owner: "o", type: "hf-gate-accept", payload: { repos: ["org/one"], approvedDecisionId: 7 } }).code, 400);
  assert.equal(mk({ ...approved, answer: "先不要" }, () => st()).svc.submit({ owner: "o", type: "hf-gate-accept", payload: { repos: ["org/one"], approvedDecisionId: 7 } }).code, 400);
  assert.equal(sub({ repos: ["evil/other"], approvedDecisionId: 7 }), 400);
  assert.equal(sub({ repos: ["../../x"], approvedDecisionId: 7 }), 400);
  await m.svc.idle();
  assert.ok(!m.calls.some((c) => c.startsWith("new_page")), "驗證失敗不能開分頁");
});

test("執行：可按的按下並確認開通；要填欄位的不按；已開通的跳過", async () => {
  const m = mk(approved, (repo, cur) => repo === "org/form" ? st({ url: cur, forms: [{ action: "x", fields: [{ type: "text", name: "company" }], buttons: ["Agree and access repository"] }] })
    : repo === "org/done" ? st({ url: cur, granted: true, forms: [] }) : st({ url: cur }));
  const r = m.svc.submit({ owner: "claude:x", type: "hf-gate-accept", payload: { repos: ["org/one", "https://huggingface.co/org/two", "org/form", "org/done"], approvedDecisionId: 7 } });
  assert.equal(r.code, 202, JSON.stringify(r.body));
  await m.svc.idle();
  const j = m.svc.get(r.body.jobId);
  assert.equal(j.status, "done", j.reason);
  assert.deepEqual(j.result.results.map((x) => [x.repo, x.status]), [["org/one", "accepted"], ["org/two", "accepted"], ["org/form", "needs-user"], ["org/done", "already"]]);
  assert.deepEqual([...m.clicked].sort(), ["org/one", "org/two"]);
});

test("未登入：停在第一個，不按任何東西，工作失敗並說要先登入", async () => {
  const m = mk(approved, (repo, cur) => st({ url: cur, login: true }));
  const r = m.svc.submit({ owner: "claude:x", type: "hf-gate-accept", payload: { repos: ["org/one", "org/two"], approvedDecisionId: 7 } });
  await m.svc.idle();
  const j = m.svc.get(r.body.jobId);
  assert.equal(j.status, "failed"); assert.match(j.reason, /登入/);
  assert.equal(j.result.results.length, 1); assert.equal(m.clicked.size, 0);
});

test("hfStateFromSnapshot：搜尋框不算表單欄位；表單外的同意按鈕也找得到 uid", async () => {
  const { hfStateFromSnapshot } = await import("../src/browser/hf-gate.mjs");
  const s = hfStateFromSnapshot({ snapshot: { id: "r", role: "RootWebArea", url: "https://huggingface.co/a/b", children: [{ id: "q", role: "textbox", name: "Search models" }, { id: "x", role: "StaticText", name: "You need to agree to share your contact information to access this model" }, { id: "k", role: "button", name: "Agree and access repository" }] } });
  assert.equal(s.agreeUid, "k"); assert.equal(s.forms[0].fields.length, 0); assert.equal(s.login, false);
});
