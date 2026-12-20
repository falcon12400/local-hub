---
name: agy-no-image-viewing
description: >-
  Antigravity（agy）對話專用：任何時候要「看」圖片（截圖、相簿、封面、拼圖、.jpg/.png/.webp/.gif）之前先讀。
  agy 對話一律不自己看圖，統一改用 local-hub 的臨時對話取得文字描述，避免圖片載入累積超過單一對話 24 MiB 上限而整個對話報廢。
  不適用於 Claude／Codex 對話，也不適用於「不需要看內容」的檔案搬移、改名、上傳。
---

# agy 不看圖：統一用臨時對話看圖

單一來源：`<local-hub>/skills/agy-no-image-viewing/SKILL.md`（使用者 #3229／#3232，2026-12-16）。副本在 `C:\Users\user\.gemini\config\skills\agy-no-image-viewing\`。

## 為什麼
Antigravity 單一對話的圖片載入有上限（約 24 MiB，錯誤 `request inline media budget exceeded`）。一旦超過，**整個對話之後每一則訊息都會失敗，只能換新對話**，官方沒有修法。事件紀錄：專案文件。

## 規則
1. **不要**用 read_file／檢視工具開任何圖片，不要貼截圖，不要開啟相簿拼圖。使用者傳來的圖片附件也一樣：只拿路徑，不自己看。
2. 需要知道圖片內容時，呼叫臨時對話（不建立對話、不佔你的圖片額度，回傳文字）：

```
node <local-hub>/src/cli.mjs ephemeral --task faithful-prompt --model fast --prompt "請描述這張圖片的內容、文字與重點" --image "<圖片完整路徑>" --from "<你的對話名稱>"
```

- 可重複 `--image` 一次給多張；單張 ≤20 MB、整組 ≤100 MB；路徑要在允許的根目錄內。
- 詳細用法：`<local-hub>/docs/EPHEMERAL-INFERENCE.md`。
3. 大量圖片的批次處理（縮圖、拼圖、重新命名、上傳）在腳本裡做，**只把文字結果帶回對話**。
4. 對話變長（數百則訊息、處理過很多圖）時，主動告訴使用者「建議換新對話」，並附交接說明。
