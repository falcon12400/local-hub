#!/bin/zsh
# 按兩下：在桌面工作階段啟動平台（才讀得到鑰匙圈）→ 打開首次設定頁（設定完成後改開平台）→ 視窗自己關掉。
# 遠端啟動時先放一個 work/quiet 檔：只啟動平台，不開網頁。
# 安全設定：不接回、不凍結、不整理記憶、不列 agy；工作資料夾都在本專案內。
cd "${0:A:h}/../.." || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export HUB_WORK_ROOT="$PWD/work" HUB_SHARED_DIR="$PWD/work/shared"
mkdir -p data logs work
[ -f data/lifecycle-config.json ] || printf '%s' '{"schemaVersion":3,"enabled":false,"sessions":[],"idle":{"enabled":false}}' > data/lifecycle-config.json
[ -f data/app-config.json ] || printf '%s' '{"memory":{"enabled":false},"agyEnabled":false,"codexAuto":true,"allowedLogins":[]}' > data/app-config.json
QUIET=0; [ -f work/quiet ] && QUIET=1; rm -f work/quiet

OLD="$(lsof -t -nP -iTCP:8702 -sTCP:LISTEN 2>/dev/null)"
if [ -n "${OLD}" ]; then kill ${=OLD}; sleep 2; fi
# setsid 讓平台脫離這個終端機視窗，關掉視窗不影響平台
perl -MPOSIX -e 'fork and exit; setsid; exec @ARGV' sh -c 'exec node src/server.mjs > logs/server.out 2>&1 < /dev/null'
sleep 6

if ! curl -s -m 5 http://127.0.0.1:8702/api/health >/dev/null; then
  echo "平台沒有啟動成功，請把下面內容截圖傳給 Claude："; tail -20 logs/server.out; exit 1
fi
# 還沒設定完就打開首次設定頁
if [ "${QUIET}" = 0 ]; then
  if [ -f data/setup-done ]; then node src/cli.mjs open >/dev/null; else open "http://127.0.0.1:8702/setup"; fi
fi
zsh "scripts/mac/close-window.sh"
