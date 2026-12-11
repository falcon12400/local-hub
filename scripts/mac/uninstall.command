#!/bin/zsh
# 按兩下：移除平台。
cd "${0:A:h}/../.." || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
ANSWER="$(osascript -e 'button returned of (display dialog "要移除平台嗎？會停止平台、關閉手機連線、移除它裝的技能與自動啟動，並刪除平台資料夾（含訊息紀錄與 work 裡的檔案）。" buttons {"取消","移除"} default button "取消")')"
[ "${ANSWER}" = "移除" ] || exit 0
node scripts/uninstall.mjs --yes --delete-folder
osascript -e 'display dialog "移除完成。" buttons {"好"} default button 1' >/dev/null
