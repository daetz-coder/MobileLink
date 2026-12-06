#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
source "$root/tools/build-resources.sh"
mobile="$root/upstream/t3code/apps/mobile"
android_dir="$mobile/android"
temp_dir=$(mktemp -d)
stable_jdk="$HOME/.local/share/mobilecodex/jdk-17"
max_workers="${MOBILELINK_GRADLE_WORKERS:-2}"

# 固定 JDK：每次把 JDK 解压到临时目录会让 Gradle 另起 daemon，旧 daemon 会滞留数小时。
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

cleanup() {
  (cd "$android_dir" 2>/dev/null && ./gradlew --stop >/dev/null 2>&1) || true
  rm -rf "$temp_dir"
}
trap cleanup EXIT
export MOBILELINK_INVENTORY="$temp_dir/runtime.json"
export APP_VARIANT=production NODE_ENV=production CI=1
mobilelink_apply_build_limits
max_workers="$MOBILELINK_GRADLE_WORKERS"
# Use seconds since 2025-01-01 UTC so local and CI releases share a version sequence.
export MOBILELINK_ANDROID_VERSION_CODE="${MOBILELINK_ANDROID_VERSION_CODE:-$(( $(date +%s) - 1735689600 ))}"
source_digest=$(python3 tools/distribution/package.py --fingerprint)
(cd "$mobile" && node_modules/.bin/expo prebuild --platform android --no-install)
mobilelink_apply_gradle_limits "$android_dir" release
mobilelink_prepare_ninja_wrapper "$android_dir"
(cd "$mobile/android" && ./gradlew :app:assembleRelease :app:mobileLinkRuntimeInventory \
  -I "$root/tools/distribution/android-notices.gradle" -PreactNativeArchitectures=arm64-v8a --max-workers="$max_workers" "$@")
sdk_dir=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME to the Android SDK directory}}
apk="$mobile/android/app/build/outputs/apk/release/app-release.apk"
build_tools_version="${MOBILELINK_BUILD_TOOLS_VERSION:-}"
if [[ -z "$build_tools_version" ]]; then
  if [[ -d "$sdk_dir/build-tools/37.0.0" ]]; then
    build_tools_version="37.0.0"
  elif [[ -d "$sdk_dir/build-tools" ]]; then
    build_tools_version="$(ls -1 "$sdk_dir/build-tools" | sort -V | tail -n 1)"
  fi
fi
sdk_tools="$sdk_dir/build-tools/${build_tools_version:?No Android build-tools found under $sdk_dir/build-tools}"
"$sdk_tools/apksigner" verify "$apk"
"$sdk_tools/aapt" dump badging "$apk" > "$temp_dir/badging"
grep -q "^package: name='io.github.daetzcoder.mobilelink'" "$temp_dir/badging"
grep -q "^package:.* versionCode='$MOBILELINK_ANDROID_VERSION_CODE' " "$temp_dir/badging"
grep -qx "native-code: 'arm64-v8a'" "$temp_dir/badging"
if [[ "$source_digest" != "$(python3 tools/distribution/package.py --fingerprint)" ]]; then
  echo "Source changed during build. Re-run to package matching code and binaries." >&2
  exit 1
fi
python3 tools/distribution/package.py "$apk" "$MOBILELINK_INVENTORY"
bash "$root/tools/distribution/build-bridge.sh"
