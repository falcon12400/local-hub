// 使用者回報問題（#4945）：送到專案維護者的 Firestore。那邊的規則只准新增、誰都不能讀（firebase/firestore.rules）。
// 送使用者打的文字、平台版本、作業系統；使用者勾選時另附整理過的紀錄（feedback-logs.mjs），不含對話內容與裝置識別。
// 不帶任何金鑰：匿名寫入由 Firestore 規則控管。
const PROJECT = "localhub-feedback-eca2a1";
const URL_ = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/feedback`;
const OS = { win32: "Windows", darwin: "macOS", linux: "Linux" };

export function createFeedback({ fetchFn = fetch, now = Date.now, platform = process.platform, gapMs = 60_000 } = {}) {
  let last = 0;
  return async function send(text, version, { phoneLog = "", platformLog = "" } = {}) {
    const t = String(text ?? "").trim();
    if (!t) return { ok: false, message: "請先寫下遇到的問題" };
    if (t.length > 2000) return { ok: false, message: "最多 2000 字" };
    if (now() - last < gapMs) return { ok: false, message: "剛送過一則，請一分鐘後再送" };
    const s = (v) => ({ stringValue: v });
    try {
      const r = await fetchFn(URL_, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ fields: { text: s(t), version: s(String(version || "unknown").slice(0, 40)), os: s(OS[platform] || platform), ...(phoneLog ? { phoneLog: s(phoneLog) } : {}), ...(platformLog ? { platformLog: s(platformLog) } : {}) } }) });
      if (!r.ok) return { ok: false, message: `送出失敗（${r.status}），請稍後再試` };
    } catch { return { ok: false, message: "連不上回報伺服器，請確認網路" }; }
    last = now();
    return { ok: true, message: "已送出，謝謝回報" };
  };
}
