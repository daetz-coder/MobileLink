#!/usr/bin/env bash
# 安装与原生构建的 CPU / 内存上限。
# 由 tools/*.sh source，也可以单独执行查看当前取值：
#   bash tools/build-resources.sh
#
# 可覆盖的环境变量：
#   MOBILELINK_GRADLE_WORKERS           Gradle 并发任务数（默认按核数取 2）
#   MOBILELINK_JVM_CPU_COUNT            JVM 内可见的 CPU 数（默认同 Gradle 并发数）
#   MOBILELINK_GRADLE_HEAP_MB           Gradle daemon 堆上限（debug 2560 / release 3072）
#   MOBILELINK_KOTLIN_HEAP_MB           Kotlin daemon 堆上限（默认 1536）
#   MOBILELINK_NODE_HEAP_MB             Node / Metro 堆上限（默认 2048）
#   MOBILELINK_METRO_WORKERS            Metro 打包 worker 数（默认 2）
#   MOBILELINK_NINJA_JOBS               CMake / Ninja 并发数（默认同 Gradle 并发数，0 表示不限制）
#   MOBILELINK_PNPM_CHILD_CONCURRENCY   pnpm 生命周期脚本并发数（默认 2）
#   MOBILELINK_PNPM_NETWORK_CONCURRENCY pnpm 网络并发数（默认 4）

mobilelink_cpu_count() {
  if command -v sysctl >/dev/null 2>&1; then
    local cpus
    cpus="$(sysctl -n hw.ncpu 2>/dev/null || true)"
    if [[ -n "$cpus" ]]; then
      printf '%s\n' "$cpus"
      return 0
    fi
  fi
  getconf _NPROCESSORS_ONLN 2>/dev/null || printf '4\n'
}

mobilelink_default_workers() {
  local cpus workers
  cpus="$(mobilelink_cpu_count)"
  workers=$(( cpus / 6 ))
  (( workers < 2 )) && workers=2
  (( workers > 3 )) && workers=3
  printf '%s\n' "$workers"
}

mobilelink_apply_build_limits() {
  export MOBILELINK_GRADLE_WORKERS="${MOBILELINK_GRADLE_WORKERS:-$(mobilelink_default_workers)}"
  export MOBILELINK_JVM_CPU_COUNT="${MOBILELINK_JVM_CPU_COUNT:-$MOBILELINK_GRADLE_WORKERS}"
  export MOBILELINK_KOTLIN_HEAP_MB="${MOBILELINK_KOTLIN_HEAP_MB:-1536}"
  export MOBILELINK_NODE_HEAP_MB="${MOBILELINK_NODE_HEAP_MB:-2048}"
  export MOBILELINK_METRO_WORKERS="${MOBILELINK_METRO_WORKERS:-2}"
  export MOBILELINK_NINJA_JOBS="${MOBILELINK_NINJA_JOBS:-$MOBILELINK_GRADLE_WORKERS}"
  export MOBILELINK_PNPM_CHILD_CONCURRENCY="${MOBILELINK_PNPM_CHILD_CONCURRENCY:-2}"
  export MOBILELINK_PNPM_NETWORK_CONCURRENCY="${MOBILELINK_PNPM_NETWORK_CONCURRENCY:-4}"

  case " ${NODE_OPTIONS:-} " in
    *" --max-old-space-size="*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$MOBILELINK_NODE_HEAP_MB" ;;
  esac
  export CMAKE_BUILD_PARALLEL_LEVEL="${CMAKE_BUILD_PARALLEL_LEVEL:-$MOBILELINK_NINJA_JOBS}"
}

mobilelink_print_limits() {
  printf 'Gradle workers:   %s\n' "$MOBILELINK_GRADLE_WORKERS"
  printf 'JVM CPU count:    %s\n' "$MOBILELINK_JVM_CPU_COUNT"
  printf 'Gradle heap:      %s MB\n' "${MOBILELINK_GRADLE_HEAP_MB:-2560 (debug) / 3072 (release)}"
  printf 'Kotlin heap:      %s MB\n' "$MOBILELINK_KOTLIN_HEAP_MB"
  printf 'Node heap:        %s MB\n' "$MOBILELINK_NODE_HEAP_MB"
  printf 'Metro workers:    %s\n' "$MOBILELINK_METRO_WORKERS"
  printf 'Ninja jobs:       %s\n' "$MOBILELINK_NINJA_JOBS"
  printf 'pnpm children:    %s\n' "$MOBILELINK_PNPM_CHILD_CONCURRENCY"
}

# 把上限写进 Expo 生成的 android/gradle.properties。
# $1 = android 目录，$2 = debug | release
mobilelink_apply_gradle_limits() {
  local android_dir="$1"
  local profile="${2:-debug}"
  local prop="$android_dir/gradle.properties"
  [[ -f "$prop" ]] || return 0

  local heap="${MOBILELINK_GRADLE_HEAP_MB:-}"
  if [[ -z "$heap" ]]; then
    if [[ "$profile" == "release" ]]; then
      heap=3072
    else
      heap=2560
    fi
  fi

  python3 - "$prop" "$heap" "$MOBILELINK_KOTLIN_HEAP_MB" "$MOBILELINK_GRADLE_WORKERS" "$MOBILELINK_JVM_CPU_COUNT" <<'PY'
import sys

path, heap, kotlin_heap, workers, cpus = sys.argv[1:6]
managed = {
    "org.gradle.jvmargs",
    "kotlin.daemon.jvmargs",
    "org.gradle.workers.max",
    "org.gradle.parallel",
    "org.gradle.caching",
    "org.gradle.daemon.idletimeout",
}
block = "\n".join(
    [
        "# >>> mobilelink resource limits (managed by tools/build-resources.sh) >>>",
        f"org.gradle.jvmargs=-Xmx{heap}m -XX:MaxMetaspaceSize=768m -XX:ActiveProcessorCount={cpus}",
        f"kotlin.daemon.jvmargs=-Xmx{kotlin_heap}m -XX:MaxMetaspaceSize=512m -XX:ActiveProcessorCount={cpus}",
        f"org.gradle.workers.max={workers}",
        "org.gradle.parallel=true",
        # 复用 Kotlin/Java/CMake 产物：prebuild 重建 android/ 后仍能命中上一次的编译结果。
        "org.gradle.caching=true",
        "org.gradle.daemon.idletimeout=900000",
        "# <<< mobilelink resource limits <<<",
        "",
    ]
)

with open(path) as file:
    lines = file.read().splitlines()
out = []
skip = False
for line in lines:
    if line.startswith("# >>> mobilelink resource limits"):
        skip = True
        continue
    if skip:
        if line.startswith("# <<< mobilelink resource limits"):
            skip = False
        continue
    key = None
    if "=" in line and not line.lstrip().startswith("#"):
        key = line.split("=", 1)[0].strip()
    if key in managed:
        continue
    out.append(line)

while out and not out[-1].strip():
    out.pop()
if out:
    out.append("")
with open(path, "w") as file:
    file.write("\n".join(out) + block)
PY
}

mobilelink_android_sdk() {
  local android_dir="$1"
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -z "$sdk" && -f "$android_dir/local.properties" ]]; then
    sdk="$(sed -n 's/^sdk\.dir=//p' "$android_dir/local.properties" | tail -n 1)"
    sdk="${sdk//\\ / }"
    sdk="${sdk//\\:/:}"
  fi
  printf '%s\n' "$sdk"
}

mobilelink_remove_managed_cmake_dir() {
  local local_props="$1"
  local wrapper="$2"
  [[ -f "$local_props" ]] || return 0
  grep -qxF "cmake.dir=$wrapper" "$local_props" || return 0
  python3 - "$local_props" <<'PY'
import sys

path = sys.argv[1]
with open(path) as file:
    lines = [line for line in file.read().splitlines() if not line.startswith("cmake.dir=")]
with open(path, "w") as file:
    file.write("\n".join(lines) + ("\n" if lines else ""))
PY
}

# AGP 调用 ninja 时不会传 -j，默认按 核数+2 并发。用 cmake.dir 指向一个
# 转发脚本，在真正执行 ninja 时补上 -j。仅在 SDK 自带 CMake 时启用。
mobilelink_prepare_ninja_wrapper() {
  local android_dir="$1"
  local jobs="${MOBILELINK_NINJA_JOBS:-2}"
  local wrapper="$HOME/.local/share/mobilecodex/cmake-wrapper"
  local local_props="$android_dir/local.properties"

  if [[ "$jobs" == "0" ]]; then
    mobilelink_remove_managed_cmake_dir "$local_props" "$wrapper"
    return 0
  fi

  local sdk cmake_root version
  sdk="$(mobilelink_android_sdk "$android_dir")"
  if [[ -z "$sdk" || ! -d "$sdk/cmake" ]]; then
    mobilelink_remove_managed_cmake_dir "$local_props" "$wrapper"
    return 0
  fi

  if [[ -x "$sdk/cmake/3.22.1/bin/cmake" && -x "$sdk/cmake/3.22.1/bin/ninja" ]]; then
    cmake_root="$sdk/cmake/3.22.1"
  else
    version="$(ls -1 "$sdk/cmake" 2>/dev/null | sort -V | tail -n 1)"
    if [[ -z "$version" || ! -x "$sdk/cmake/$version/bin/cmake" || ! -x "$sdk/cmake/$version/bin/ninja" ]]; then
      mobilelink_remove_managed_cmake_dir "$local_props" "$wrapper"
      return 0
    fi
    cmake_root="$sdk/cmake/$version"
  fi

  mkdir -p "$wrapper/bin"

  cat > "$wrapper/bin/cmake" <<EOF
#!/bin/sh
exec "$cmake_root/bin/cmake" "\$@"
EOF

  cat > "$wrapper/bin/ninja" <<EOF
#!/bin/sh
exec "$cmake_root/bin/ninja" -j $jobs "\$@"
EOF

  chmod +x "$wrapper/bin/cmake" "$wrapper/bin/ninja"

  local existing=""
  [[ -f "$local_props" ]] && existing="$(sed -n 's/^cmake\.dir=//p' "$local_props" | tail -n 1)"
  if [[ -n "$existing" && "$existing" != "$wrapper" ]]; then
    echo "warning: local.properties 已设置 cmake.dir=$existing，跳过 Ninja 并发限制" >&2
    return 0
  fi

  python3 - "$local_props" "$wrapper" <<'PY'
import os
import sys

path, wrapper = sys.argv[1], sys.argv[2]
lines = []
if os.path.exists(path):
    with open(path) as file:
        lines = file.read().splitlines()
lines = [line for line in lines if not line.startswith("cmake.dir=")]
while lines and not lines[-1].strip():
    lines.pop()
lines.append(f"cmake.dir={wrapper}")
with open(path, "w") as file:
    file.write("\n".join(lines) + "\n")
PY
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  mobilelink_apply_build_limits
  mobilelink_print_limits
fi
