#!/bin/zsh
# 按兩下：用瀏覽器打開本機整合平台（自動配對），然後關掉這個視窗。
cd "${0:A:h}/../.." || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! curl -s -m 5 http://127.0.0.1:8702/api/health >/dev/null; then
  echo "平台沒有在跑，先按兩下同一個資料夾的 start.command。"; exit 1
fi
node src/cli.mjs open >/dev/null && zsh scripts/mac/close-window.sh
