# 安裝步驟（給執行安裝的 agent 看）

安裝由程式完成，你只要跑一個指令。

## 先告訴使用者
- 安裝指令只改平台資料夾並啟動平台；其他變更由使用者在設定精靈自己按。
- 移除：`node local-hub/scripts/uninstall.mjs --yes --delete-folder`（裝到一半也能用）。

## 安裝
先確認 `node --version` 是 22.13 以上、有 git。缺的要安裝前先問使用者。

在使用者家目錄（`local-hub` 資料夾已存在就先問）：

```
git clone https://github.com/falcon12400/local-hub.git
node local-hub/scripts/install.mjs
```

已經有這個資料夾（別人直接給的）就只要執行第二行。

程式最後會印出「裝好了」。到這裡你的工作就完成了。

## 之後交給使用者
打開的設定精靈（`http://127.0.0.1:8702/setup`）會引導登入、信任資料夾、Tailscale、手機連線、開機啟動、技能、管理員。
不要代替使用者按登入、信任、授權。

## 出問題時
- 看 `local-hub/logs/server.out`。
- 檢查環境：`node local-hub/scripts/setup.mjs`
- 跑測試：在資料夾裡 `npm test`
- 公開網址 `git clone` 要求登入時，表示儲存庫是私人的：請使用者自己執行 `gh auth login`。

## 尚未支援
桌面操控、瀏覽器代操作的 Mac 版；Windows 的開機自動啟動要自行設定。
