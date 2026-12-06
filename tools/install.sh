#!/bin/bash
# MobileLink Mac 桥接一键安装：下载最新 Release，校验后运行安装器。
#   curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
set -euo pipefail
[[ "$(uname -s)" == "Darwin" ]] || { echo "MobileLink 桥接只支持 macOS。" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "需要 Node.js 22.15+（推荐 24）：brew install node" >&2; exit 1; }
node_version=$(node -p 'process.versions.node')
node_major=${node_version%%.*}
node_rest=${node_version#*.}
node_minor=${node_rest%%.*}
[[ "$node_major" -gt 22 || ( "$node_major" -eq 22 && "$node_minor" -ge 15 ) ]] || {
  echo "需要 Node.js 22.15 或更高版本（推荐 24）。" >&2
  exit 1
}
base="${MOBILELINK_RELEASE_BASE:-https://github.com/daetz-coder/MobileLink/releases/latest/download}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "下载 MobileLink 桥接包…"
curl -fL --retry 3 --proto '=https,http' -o "$tmp/MobileLink-bridge-macos.tar.gz" "$base/MobileLink-bridge-macos.tar.gz"
curl -fL --retry 3 --proto '=https,http' -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
(cd "$tmp" && grep '  MobileLink-bridge-macos.tar.gz$' SHA256SUMS | shasum -a 256 -c -)
tar -xzf "$tmp/MobileLink-bridge-macos.tar.gz" -C "$tmp"
bash "$tmp/MobileLink/install-mac.sh"
