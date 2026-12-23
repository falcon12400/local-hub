// Hugging Face gated 模型「同意授權」（使用者 #4248，claude:本機模型搜尋與備份提出）：
// 平台租用分頁，逐一打開 https://huggingface.co/<owner>/<name>，用寫死的判斷（無障礙快照）與點擊（uid）完成「Agree and access repository」，過程不經 LLM。
// 原則：未登入就停（不輸入帳密）；已開通就跳過；表單有要填的欄位、需要人工審核、或找不到唯一按鈕 → 標 needs-user，不填不猜。

export const HF_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

// 平台的 chrome-devtools daemon 關閉 evaluate_script（--no-javascript-evaluation），所以只讀無障礙快照、用 uid 點擊
// （2026-12-22 第二次實跑：evaluate_script 被拒「requires flag --javascriptEvaluation」，claude:本機模型搜尋與備份 #4290 查出）
const AGREE_RE = /^(Agree and access repository|Agree and access|Acknowledge license|I agree)/i;
const FIELD_ROLES = new Set(["textbox", "combobox", "checkbox", "radio", "listbox", "spinbutton", "searchbox", "switch"]);
// take_snapshot 的回覆 → hfDecide 用的狀態（另帶 agreeUid）
export function hfStateFromSnapshot(snap) {
  const root = snap?.snapshot; if (!root) return null;
  const nodes = []; const walk = (n, form) => { if (!n) return; const f = n.role === "form" ? n : form; nodes.push({ n, form: f }); for (const c of n.children ?? []) walk(c, f); }; walk(root, null);
  const text = nodes.map((x) => x.n.name || "").join(" ").replace(/\s+/g, " ");
  const login = nodes.some((x) => /^(link|button)$/.test(x.n.role) && /^(Log ?In|Login|Sign ?In)$/i.test((x.n.name || "").trim()));
  const granted = /You have been granted access to this (model|dataset|repo)|Gated (model|dataset): You have been granted access/i.test(text);
  const pending = /(request|requested).{0,40}(pending|awaiting|being reviewed|has been sent)|awaiting (a )?review/i.test(text);
  const agree = nodes.filter((x) => x.n.role === "button" && AGREE_RE.test((x.n.name || "").trim()));
  const isField = (x) => FIELD_ROLES.has(x.n.role) && !(x.n.role === "searchbox" || /search/i.test(x.n.name || ""));
  const form = agree[0]?.form || null;
  const fields = (form ? nodes.filter((x) => x.form === form) : nodes).filter(isField).map((x) => ({ type: x.n.role, name: x.n.name || "" }));
  const forms = agree.length ? [{ action: form ? "form" : "page", fields, buttons: agree.map((x) => x.n.name.trim()) }] : [];
  return { url: root.url || "", title: root.name || "", login, granted, pending, forms, gated: /gated|agree to share your contact|access this (model|repository)/i.test(text), agreeUid: agree.length === 1 ? agree[0].n.id : null };
}

// 由頁面狀態決定下一步（純函式，方便測試）
export function hfDecide(st) {
  if (!st) return { status: "failed", detail: "讀不到頁面狀態" };
  if (st.login) return { status: "login-required", detail: "Chrome 尚未登入 Hugging Face" };
  if (st.granted) return { status: "already", detail: "已經有權限" };
  if (st.pending) return { status: "needs-user", detail: "已送出申請、等待人工審核" };
  if (!st.forms?.length) return st.gated ? { status: "needs-user", detail: "看得到 gated 說明但找不到同意表單" } : { status: "already", detail: "沒有 gated 限制" };
  if (st.forms.length !== 1) return { status: "needs-user", detail: `同意表單有 ${st.forms.length} 個` };
  const f = st.forms[0];
  if (f.fields.length) return { status: "needs-user", detail: `表單要填 ${f.fields.length} 個欄位（${f.fields.map((x) => x.name || x.type).slice(0, 5).join("、")}）` };
  const agree = f.buttons.filter((b) => /^(Agree and access repository|Agree and access|Acknowledge license|I agree)/i.test(b));
  if (agree.length !== 1) return { status: "needs-user", detail: `同意按鈕 ${agree.length} 個（${f.buttons.slice(0, 4).join("、")}）` };
  return { status: "click", detail: agree[0] };
}

export async function runHfGate({ job, pageId, runCli, audit, sleep, paceMs = 4000 }) {
  const snapState = async () => {
    let raw;
    try { raw = await runCli(["take_snapshot", String(pageId)]); }
    catch (e) { audit(job, "hf-snapshot-error", { error: String(e.message || e).slice(0, 400) }); return null; }
    const st = hfStateFromSnapshot(raw);
    if (!st) audit(job, "hf-snapshot-unparsed", { raw: JSON.stringify(raw ?? null).slice(0, 400) });
    return st;
  };
  const read = async () => { let st = null; for (let i = 0; i < 6; i++) { st = await snapState(); if (st && /^https:\/\/huggingface\.co\//.test(st.url) && (st.login || st.granted || st.pending || st.forms.length || st.gated || i >= 2)) return st; await sleep(1500); } return st; };
  const results = [];
  for (const [i, repo] of job.payload.repos.entries()) {
    if (i) await sleep(paceMs);
    const url = `https://huggingface.co/${repo}`;
    try {
      await runCli(["navigate_page", String(pageId), "--type", "url", "--url", url]);
      await sleep(2000);
      const st = await read();
      if (st && !/^https:\/\/huggingface\.co\//.test(st.url)) { results.push({ repo, status: "failed", detail: `分頁不在 huggingface.co：${st.url.slice(0, 80)}` }); continue; }
      const d = hfDecide(st);
      audit(job, "hf-state", { repo, status: d.status, detail: d.detail });
      if (d.status === "login-required") { results.push({ repo, status: "login-required", detail: d.detail }); break; } // 沒登入，後面都不用試
      if (d.status !== "click") { results.push({ repo, status: d.status, detail: d.detail }); continue; }
      if (!st.agreeUid) { results.push({ repo, status: "needs-user", detail: "找不到唯一的同意按鈕" }); continue; }
      await runCli(["click", String(pageId), String(st.agreeUid)]);
      audit(job, "hf-click", { repo, uid: st.agreeUid, button: d.detail });
      await sleep(3000);
      await runCli(["navigate_page", String(pageId), "--type", "url", "--url", url]);
      await sleep(2000);
      const after = await read();
      if (after?.granted || (after && !after.forms?.length && !after.pending && !after.login)) results.push({ repo, status: "accepted", detail: "已同意並確認開通" });
      else if (after?.pending) results.push({ repo, status: "needs-user", detail: "已送出，等待人工審核" });
      else results.push({ repo, status: "uncertain", detail: "按了同意，但重新讀頁面沒看到已開通" });
    } catch (e) { results.push({ repo, status: "failed", detail: String(e.message || e).slice(0, 200) }); audit(job, "hf-error", { repo, error: String(e.message || e).slice(0, 120) }); }
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  return { results, summary: { accepted: count("accepted"), already: count("already"), needsUser: count("needs-user"), loginRequired: count("login-required"), failed: count("failed") + count("uncertain") } };
}
