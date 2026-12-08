#!/usr/bin/env bash
# MobileLink Android 本机构建。
#   npm run android:debug    日常增量构建，配合 Metro 调试（不含 JS 包）
#   npm run android:release  自包含 Release APK（R8 + Hermes），出包/真机验证用
#   npm run android:metro    自动配置 adb reverse 并启动 Metro 热更新服务
#   npm run android:stop     回收后台 Gradle daemon
set -euo pipefail

cd "$(dirname "$0")/.."
root="$PWD"
source "$root/tools/build-resources.sh"
mobile="$root/upstream/t3code/apps/mobile"
android_dir="$mobile/android"
stable_jdk="$HOME/.local/share/mobilecodex/jdk-17"

# 固定 JDK：临时目录里的 JDK 会让 Gradle 每次新起 daemon，旧 daemon 会滞留数小时。
case "${JAVA_HOME:-}" in
  ""|/private/tmp/*|/tmp/*|/var/folders/*)
    if [[ -x "$stable_jdk/bin/java" ]]; then
      if [[ -n "${JAVA_HOME:-}" ]]; then
        echo "warning: JAVA_HOME=$JAVA_HOME 位于临时目录，改用固定 JDK $stable_jdk" >&2
      fi
      export JAVA_HOME="$stable_jdk"
      export PATH="$JAVA_HOME/bin:$PATH"
    fi
    ;;
esac

mode="${1:-debug}"
shift || true
install=0
gradle_args=()
for arg in "$@"; do
  case "$arg" in
    --install) install=1 ;;
    *) gradle_args+=("$arg") ;;
  esac
done

case "$mode" in
  stop)
    [[ -d "$android_dir" ]] && (cd "$android_dir" && ./gradlew --stop)
    exit 0
    ;;
  metro)
    adb="${ADB:-}"
    if [[ -z "$adb" ]]; then
      if command -v adb >/dev/null 2>&1; then
        adb="$(command -v adb)"
      else
        sdk="$(mobilelink_android_sdk "$android_dir" 2>/dev/null || true)"
        [[ -n "$sdk" && -x "$sdk/platform-tools/adb" ]] && adb="$sdk/platform-tools/adb"
      fi
    fi
    if [[ -n "$adb" ]]; then
      serial="${ANDROID_SERIAL:-}"
      if [[ -z "$serial" ]]; then
        online=()
        while IFS= read -r line; do
          [[ -n "$line" ]] && online+=("$line")
        done < <("$adb" devices | awk 'NR>1 && $2=="device" {print $1}')
        if [[ "${#online[@]}" == "1" ]]; then
          serial="${online[0]}"
        fi
      fi
      if [[ -n "$serial" ]]; then
        "$adb" -s "$serial" reverse tcp:8081 tcp:8081 || true
      fi
    fi
    mobilelink_apply_build_limits
    cd "$mobile"
    exec pnpm exec expo start --dev-client --scheme mobilelink --max-workers "$MOBILELINK_METRO_WORKERS"
    ;;
  debug|release) ;;
  *)
    echo "用法: npm run android:{debug|release|metro|stop} -- [--install] [gradle 参数...]" >&2
    exit 2
    ;;
esac

if [[ ! -d "$android_dir" ]]; then
  echo "缺少 android 工程：先运行 (cd $mobile && node_modules/.bin/expo prebuild --platform android --no-install)" >&2
  exit 1
fi

mobilelink_apply_build_limits
mobilelink_apply_gradle_limits "$android_dir" "$mode"
mobilelink_prepare_ninja_wrapper "$android_dir"

task="assembleDebug"
workers="$MOBILELINK_GRADLE_WORKERS"
apk="$android_dir/app/build/outputs/apk/debug/app-debug.apk"
if [[ "$mode" == "release" ]]; then
  task="assembleRelease"
  apk="$android_dir/app/build/outputs/apk/release/app-release.apk"
fi

(cd "$android_dir" && ./gradlew ":app:$task" \
  -PreactNativeArchitectures=arm64-v8a \
  --max-workers="$workers" --console=plain \
  ${gradle_args[@]+"${gradle_args[@]}"})

if [[ "$install" == "1" ]]; then
  serial="${ANDROID_SERIAL:-}"
  adb="${ADB:-}"
  if [[ -z "$adb" ]]; then
    if command -v adb >/dev/null 2>&1; then
      adb="$(command -v adb)"
    elif [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/platform-tools/adb" ]]; then
      adb="$ANDROID_HOME/platform-tools/adb"
    fi
  fi
  if [[ -z "$adb" ]]; then
    echo "--install 找不到 adb；请设置 ANDROID_HOME 或把 platform-tools 加入 PATH。" >&2
    exit 1
  fi
  if [[ -z "$serial" ]]; then
    echo "--install 需要指定 USB 真机序列号：ANDROID_SERIAL=<序列号> npm run android:$mode -- --install" >&2
    "$adb" devices -l >&2 || true
    exit 1
  fi
  if [[ "$("$adb" -s "$serial" get-state 2>/dev/null || true)" != "device" ]]; then
    echo "设备 $serial 不在线或未授权：" >&2
    "$adb" devices -l >&2 || true
    exit 1
  fi
  "$adb" -s "$serial" install -r "$apk"
  if [[ "$mode" == "debug" ]]; then
    "$adb" -s "$serial" reverse tcp:8081 tcp:8081
  fi
fi

if [[ "$mode" == "debug" ]]; then
  cat <<'MSG_EOF'

Debug 包不内嵌 JS，真机调试前先做端口反向并启动 Metro：
  adb -s <序列号> reverse tcp:8081 tcp:8081
  (cd upstream/t3code/apps/mobile && NODE_OPTIONS=--max-old-space-size=2048 pnpm exec expo start --dev-client --scheme t3code)

只改 JS 时 Metro 热更新即可；改原生代码才需要重新 npm run android:debug。
Debug 与 Release 使用同一应用 ID，调试包会覆盖手机上的 Release 包。
MSG_EOF
fi

if [[ "${MOBILELINK_STOP_GRADLE:-0}" == "1" ]]; then
  (cd "$android_dir" && ./gradlew --stop)
fi
