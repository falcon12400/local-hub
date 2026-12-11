---
name: clickable-links
description: 在 local-hub 對使用者提及可開啟的網址或其他對話時，產生可點的 Markdown 超連結。回覆包含使用者應開啟的目的地時使用；程式碼、日誌、JSON 與需原樣複製的設定值不使用。
---

# 可點連結

使用者要開啟網址時，輸出 Markdown 連結，不要只貼裸網址：

```markdown
[開啟圍棋服務](https://example.com)
```

提及 local-hub 裡另一個可跳轉的對話時，先從目前對話清單或 `C:\Dev\shared-notes\專案與負責對話.md` 找到**確切** conversation ID，再輸出：

```markdown
[前往排程管理](local-hub://conversation/codex%3A01a19a6a-685c-7e00-80cc-b51694c0007e)
```

Claude 對話的 ID 是 `claude:<對話名稱>`（不是 sessionId 或 job id）。conversation ID 放在網址路徑時要 percent-encode；不可猜測 ID。找不到確切 ID 時，說明無法建立跳轉連結，並提供對話名稱讓使用者在清單搜尋。

## 安全界線

- 外部連結只使用有效的 `http://` 或 `https://`。
- 不將 `file:`、`content:`、`intent:`、憑證或不可信 custom scheme 做成連結。
- 程式碼、命令、JSON、日誌、API 範例，或使用者明確要複製原始 URL 時，保留原始文字。
- 若訊息同時有可點連結與可複製技術資料，將技術資料另放在程式碼區塊。

local-hub Android App 支援 Markdown 連結。使用者導向一律優先使用有意義標籤的 Markdown 連結，方便辨識與點擊。
