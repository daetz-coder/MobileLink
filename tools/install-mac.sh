#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if [[ -f "$here/../bridge/server.mjs" ]]; then
  root="$(cd "$here/.." && pwd)"
  source "$root/tools/build-resources.sh"
  mobilelink_apply_build_limits
  npm ci --prefer-offline --no-audit
  layout=source
elif [[ -f "$here/bridge.cjs" ]]; then
  root="$here"
  layout=bundle
else
  echo "找不到桥接服务文件：需要仓库中的 bridge/ 或发行包中的 bridge.cjs。" >&2
  exit 1
fi
runtime="$HOME/Library/Application Support/MobileCodex/server"
label=com.mobilecodex.phone
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$runtime" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/MobileCodex"
# 旧版把整个 scripts/ 和 server.mjs 复制进来，升级时一并清掉。
rm -rf "$runtime/scripts" "$runtime/bridge" "$runtime/server.mjs"
if [[ "$layout" == source ]]; then
  rsync -a "$root/bridge/" "$runtime/bridge/"
  cp "$root/package.json" "$root/package-lock.json" "$runtime/"
  (cd "$runtime" && npm ci --prefer-offline --omit=dev --no-audit)
  entry="$runtime/bridge/server.mjs"
else
  cp "$root/bridge.cjs" "$runtime/bridge.cjs"
  printf '{"private":true,"type":"commonjs"}\n' > "$runtime/package.json"
  entry="$runtime/bridge.cjs"
fi
[[ -f "$root/VERSION" ]] && cp "$root/VERSION" "$runtime/VERSION"
python3 - "$plist" "$runtime" "$(command -v node)" "$label" "$entry" <<'PY'
import os, plistlib, sys
path, root, node, label, entry = sys.argv[1:]
with open(path, 'wb') as f:
    plistlib.dump(dict(Label=label, ProgramArguments=[node, entry], WorkingDirectory=root, RunAtLoad=True, KeepAlive=True, StandardErrorPath=os.path.expanduser('~/Library/Logs/MobileCodex/server.err')),f)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl kickstart -k "$domain/$label"
else
  launchctl bootstrap "$domain" "$plist"
fi
