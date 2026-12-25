---
name: desktop-control
description: 使用者要你看螢幕或操作這台 Windows 電腦上的程式（截圖、點擊、打字、按鍵、捲動、拖曳）時使用。需先由使用者在電腦啟用「電腦操控」插件。
---

# 電腦操控

1. 第一次動作前讀 `<local-hub>/data/plugins/desktop-control/SAFETY.md` 並遵守。
2. 指令（Windows）：
```
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File <local-hub>\data\plugins\desktop-control\dg-hidden.ps1 help
```
Mac 用 `node <local-hub>/data/plugins/desktop-control/dg.mjs help`。
把 `help` 換成 `list_windows`、`capture_window windowId=…`、`read_ui_tree windowId=…`、`click …`、`type_text text="…"`、`press_keys keys=…`、`release_desktop`。
3. 回應「插件沒有啟用」或「急停中」就停下來告訴使用者，不要自己啟用或解除。
