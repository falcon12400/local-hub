---
name: send-file
description: 要把檔案（文件、表格、PDF、文字檔、壓縮檔、圖片等）交給使用者時使用。使用者主要用手機，只寫檔案路徑他拿不到；用平台指令傳過去，手機 App 和網頁就能下載。
---

# 傳檔案給使用者

`<local-hub>` 是平台程式的安裝資料夾。

```
node <local-hub>/src/cli.mjs artifact publish "<你的對話>" --path "<檔案完整路徑>" --title "<短標題>"
```

- `<你的對話>`：Claude 用 `claude:<對話名稱>`；Codex 用 `codex:<thread id>`；Antigravity 用 `agy:<conversation id>`。用 `node <local-hub>/src/cli.mjs ids` 查。
- 路徑要完整路徑，單檔 200 MB 以內。金鑰、密碼、登入資料類的檔案和平台自己的資料會被擋。
- 指令回傳 `id` 才算傳成功；回傳 `error` 就照訊息處理，不要跟使用者說已經傳了。
- 只傳使用者需要看的檔案，不要整批洗版。
