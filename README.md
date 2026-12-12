# AI 驛站（Relay Inn）

程式代號 local-hub。

在自己的電腦上管理 Claude、Codex、Antigravity 的對話，用手機或網頁收發訊息。只在你的 Tailscale 網路裡使用。

## 安裝

需要：Mac（macOS 13 以上）或 Windows 10 以上、Node.js 22.13 以上、git。

在家目錄執行：

```
git clone https://github.com/falcon12400/local-hub.git
node local-hub/scripts/install.mjs
```

或把下面這句貼給你的 Claude Code／Codex：

```
請照 https://github.com/falcon12400/local-hub 的 INSTALL.md 幫我安裝
```

裝完會打開設定精靈，登入、手機連線這些由你自己按。

## 更新

在跑平台的電腦打開設定頁（目錄 →「設定」），最下面的「更新」會顯示有沒有新版，按了才更新；啟動失敗會退回原本版本。你的設定、訊息紀錄和工作檔案不會被覆蓋。

## 移除（安裝前先看）

安裝指令只會改 `local-hub` 這個資料夾並啟動平台。資料夾以外的變更（技能、通知掛勾、開機自動啟動、手機連線）都是你在設定精靈按了才做，而且有紀錄。

隨時可以移除，裝到一半也可以：

```
node local-hub/scripts/uninstall.mjs --yes --delete-folder
```

Mac 也可以按兩下 `scripts/mac/uninstall.command`。不加 `--yes` 只會列出會做什麼。

不會動你的 Claude／Codex 帳號與對話紀錄、Tailscale 本身、你自己裝的軟體。

## 目前狀態（開發中）
- Mac：安裝、啟動、網頁版、Claude 與 Codex 收發訊息試過。
- Windows：作者日常使用，但這份乾淨版沒有在全新的 Windows 電腦上裝過。
- Android App 原始碼在 `android-app/`，要自己建置與簽章。
