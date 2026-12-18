#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if [[ -f "$here/../bridge/server.mjs" ]]; then
  root="$(cd "$here/.." && pwd)"
  source "$root/tools/build-resources.sh"
  mobilelink_apply_build_limits
  layout=source
elif [[ -f "$here/bridge.mjs" ]]; then
  root="$here"
  layout=bundle
else
  echo "找不到桥接服务文件：需要仓库中的 bridge/ 或发行包中的 bridge.mjs。" >&2
  exit 1
fi
node_bin="$(command -v node 2>/dev/null || true)"
if [[ -z "$node_bin" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then
      node_bin="$candidate"
      break
    fi
  done
fi
if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
  echo "找不到可用的 node 可执行文件，请先安装 Node.js 22+ 并确保其在 PATH 中。" >&2
  exit 1
fi
runtime="$HOME/Library/Application Support/MobileLink/server"
label=com.mobilelink.bridge
legacy_label=com.mobilecodex.phone
legacy_runtime="$HOME/Library/Application Support/MobileCodex/server"
legacy_plist="$HOME/Library/LaunchAgents/$legacy_label.plist"
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$runtime" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/MobileLink"
# 旧版服务停掉，避免新旧两个桥接同时运行。
if launchctl print "$domain/$legacy_label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$legacy_label" || true
fi
rm -f "$legacy_plist"
# 旧版把整个 scripts/ 和 server.mjs 复制进来，升级时一并清掉。
# 安装成功后移除旧运行目录，避免残留旧代码。
rm -rf "$runtime/scripts" "$runtime/bridge" "$runtime/server.mjs" "$runtime/bridge.mjs" "$runtime/gemini-mac-ax.swift" "$runtime/gemini-vdisplay.m"
if [[ "$layout" == source ]]; then
  rsync -a "$root/bridge/" "$runtime/bridge/"
  cp "$root/package.json" "$root/package-lock.json" "$runtime/"
  (cd "$runtime" && npm ci --prefer-offline --omit=dev --no-audit)
  entry="$runtime/bridge/server.mjs"
else
  cp "$root/bridge.mjs" "$runtime/bridge.mjs"
  cp "$root/gemini-mac-ax.swift" "$runtime/"
  [[ -f "$root/gemini-vdisplay.m" ]] && cp "$root/gemini-vdisplay.m" "$runtime/"
  printf '{"private":true,"type":"module"}\n' > "$runtime/package.json"
  rm -f "$runtime/package-lock.json"
  rm -rf "$runtime/node_modules"
  entry="$runtime/bridge.mjs"
fi
[[ -f "$root/VERSION" ]] && cp "$root/VERSION" "$runtime/VERSION"
python3 - "$plist" "$runtime" "$node_bin" "$label" "$entry" <<'PY'
import os, plistlib, sys
path, root, node, label, entry = sys.argv[1:]
extra_paths = [
    os.path.dirname(node),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    os.path.expanduser('~/.local/bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
]
merged_path = []
for part in extra_paths + os.environ.get('PATH', '').split(':'):
    if part and part not in merged_path:
        merged_path.append(part)
with open(path, 'wb') as f:
    plistlib.dump(dict(
        Label=label,
        ProgramArguments=[node, entry],
        WorkingDirectory=root,
        EnvironmentVariables=dict(PATH=':'.join(merged_path)),
        RunAtLoad=True,
        KeepAlive=True,
        StandardErrorPath=os.path.expanduser('~/Library/Logs/MobileLink/server.err'),
    ), f)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label" >/dev/null 2>&1 || true
  sleep 1
fi
launchctl bootstrap "$domain" "$plist"
rm -rf "$legacy_runtime"
if [[ -d "$HOME/.mobilecodex" && ! -d "$HOME/.mobilelink" ]]; then
  echo "状态目录仍为 ~/.mobilecodex；重命名为 ~/.mobilelink 即可迁移，服务会继续读取旧目录。" >&2
fi

# Only repair the legacy relative-config agent after its config has moved.
frp_label=com.mobilecodex.frpc
frp_plist="$HOME/Library/LaunchAgents/$frp_label.plist"
old_client="$HOME/.mobilecodex/frp/client"
new_client="$HOME/.mobilelink/frp/client"
if [[ -f "$frp_plist" && ! -e "$old_client/frpc.toml" && -f "$new_client/frpc.toml" ]] &&
   [[ "$(plutil -extract WorkingDirectory raw "$frp_plist")" == "$old_client" &&
      "$(plutil -extract Label raw "$frp_plist")" == "$frp_label" &&
      "$(plutil -extract ProgramArguments.2 raw "$frp_plist")" == frpc.toml ]]; then
  frpc="$(plutil -extract ProgramArguments.0 raw "$frp_plist")"
  if [[ "$frpc" == */frpc && -x "$frpc" ]] && (cd "$new_client" && "$frpc" verify -c frpc.toml); then
    plutil -replace WorkingDirectory -string "$new_client" "$frp_plist"
    if launchctl print "$domain/$frp_label" >/dev/null 2>&1; then
      launchctl bootout "$domain/$frp_label"
      launchctl bootstrap "$domain" "$frp_plist"
    fi
  else
    echo "FRP 配置未通过校验，已保留原服务配置。" >&2
  fi
fi
