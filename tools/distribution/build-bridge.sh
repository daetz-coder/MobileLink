#!/usr/bin/env bash
# 生成只含 Mac 桥接服务的发行包：单文件 ESM 打包，无需 npm install。
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
out="$root/output"
esbuild="$root/node_modules/.bin/esbuild"
if [[ ! -x "$esbuild" ]]; then
  echo "缺少 esbuild：先运行 npm ci。" >&2
  exit 1
fi
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
pkg="$temp/MobileLink"
mkdir -p "$pkg" "$out"

bundle() {
  "$esbuild" "$1" --bundle --platform=node --format=esm --target=node22 \
    --external:bufferutil --external:utf-8-validate --log-level=warning \
    --banner:js="import { createRequire as __mobilelinkRequire } from 'node:module'; const require = __mobilelinkRequire(import.meta.url);" \
    --outfile="$2"
}
bundle "$root/bridge/server.mjs" "$pkg/bridge.mjs"
bundle "$root/bridge/harness-setup.mjs" "$pkg/harness-setup.mjs"

version="${MOBILELINK_VERSION#v}"
[[ -n "$version" ]] || version=$(node -p "require('./package.json').version")
commit=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
printf '%s+%s\n' "$version" "$commit" > "$pkg/VERSION"
cp "$root/tools/install-mac.sh" "$pkg/install-mac.sh"
cp "$root/tools/uninstall-mac.sh" "$pkg/uninstall-mac.sh"
cp "$root/LICENSE" "$pkg/LICENSE"
cp "$root/THIRD-PARTY-NOTICES.md" "$pkg/THIRD-PARTY-NOTICES.md"
cat > "$pkg/README.txt" <<'TXT'
MobileLink Mac bridge

1. 解压后在本目录运行：bash install-mac.sh
2. 服务会安装到 ~/Library/Application Support/MobileLink/server，
   并在 ~/Library/LaunchAgents/com.mobilelink.bridge.plist 注册登录启动。
3. 配对码位于 ~/.mobilelink/pairing-key（旧版 ~/.mobilecodex 目录会自动继续使用）。
4. Harness 用户可在本目录运行：node harness-setup.mjs pair http://127.0.0.1:<端口>
5. 卸载：bash uninstall-mac.sh；彻底清理状态：bash uninstall-mac.sh --purge-state

安装与连接说明见 https://github.com/daetz-coder/MobileLink/blob/main/docs/setup.md
TXT

tar -C "$temp" -czf "$out/MobileLink-bridge-macos.tar.gz" MobileLink
sums="$out/SHA256SUMS"
tmp_sums=$(mktemp)
if [[ -f "$sums" ]]; then
  grep -v '  MobileLink-bridge-macos.tar.gz$' "$sums" > "$tmp_sums" || true
fi
(cd "$out" && shasum -a 256 MobileLink-bridge-macos.tar.gz) >> "$tmp_sums"
mv "$tmp_sums" "$sums"
cp "$root/tools/install.sh" "$out/install.sh"
cp "$root/tools/uninstall-mac.sh" "$out/uninstall-mac.sh"
printf '%s\n' "$out/MobileLink-bridge-macos.tar.gz"
