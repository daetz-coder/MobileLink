#!/bin/bash
# 停止并移除 MobileLink Mac 桥接服务。默认保留配对码和队列状态。
#   bash tools/uninstall-mac.sh              移除服务和运行时，保留状态与日志
#   bash tools/uninstall-mac.sh --purge-state 连同状态目录和日志一并删除
set -euo pipefail
purge="${1:-}"
domain="gui/$(id -u)"
for label in com.mobilelink.bridge com.mobilecodex.phone; do
  if launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$label" || true
  fi
  rm -f "$HOME/Library/LaunchAgents/$label.plist"
done
rm -rf "$HOME/Library/Application Support/MobileLink" "$HOME/Library/Application Support/MobileCodex"
echo "已停止并移除 MobileLink 桥接服务与运行目录。"
if [[ "$purge" == "--purge-state" ]]; then
  rm -rf "$HOME/.mobilelink" "$HOME/.mobilecodex" "$HOME/Library/Logs/MobileLink" "$HOME/Library/Logs/MobileCodex"
  echo "已删除状态目录（配对码、队列和历史缓存）和日志。"
else
  echo "状态目录 ~/.mobilelink（旧版 ~/.mobilecodex）和日志 ~/Library/Logs/MobileLink 已保留；"
  echo "需要彻底清理时运行：bash tools/uninstall-mac.sh --purge-state"
fi
