#!/usr/bin/env bash
# 安装根目录与移动工作区依赖，同时限制并发，避免 CPU / 内存被打满。
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/build-resources.sh
mobilelink_apply_build_limits

npm ci --prefer-offline --no-audit --no-fund
(
  cd upstream/t3code
  pnpm install --frozen-lockfile \
    --child-concurrency="$MOBILELINK_PNPM_CHILD_CONCURRENCY" \
    --network-concurrency="$MOBILELINK_PNPM_NETWORK_CONCURRENCY"
)
