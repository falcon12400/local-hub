// 新增 ❓ 檢測模組的範本（只有平台管理者「本機整合平台」維護；流程見 docs/platform-admin/STUCK-DIAGNOSIS.md）
// 用法：複製成 src/app/detectors/<名稱>.mjs（檔名不要底線開頭），改下面三處，加測試，重啟平台即自動載入。
// 週期與門檻之後可用 POST /api/app/ask-detectors/<id> 調整，不必改檔。
export default {
  id: "my-detector-id",            // ① 唯一代號（英文、連字號）
  title: "一句話說明這個檢測抓什麼", // 通知會顯示
  tier: 0,                         // 0＝讀平台現成狀態（便宜）；1＝讀紀錄檔；2＝讀視窗內容（較貴）
  intervalSec: 20,                 // 預設檢查週期（秒，≥5）
  params: { exampleMinutes: 3 },   // 可調門檻
  description: "什麼情況下會觸發、為什麼這代表卡住",
  // ② ctx：{ ask, askerConv, targetConv, waitedMin, target（state/waitingFor/lastActivityAt…，可能 null）, busy, transcriptIdleMin, params }
  // 回傳 null＝沒問題；或 { code, severity: "info"|"warn"|"alert", note }（同 code 只通知一次）
  check: (ctx) => {
    if (!ctx.target || ctx.waitedMin < ctx.params.exampleMinutes) return null;
    return null; // ③ 在這裡寫判斷
  },
};
