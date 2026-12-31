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
  # The single-use build daemon exits itself. A global --stop would interrupt other worktrees.
  rm -rf "$temp_dir"
}
trap cleanup EXIT
export MOBILELINK_INVENTORY="$temp_dir/runtime.json"
export APP_VARIANT=production NODE_ENV=production CI=1
mobilelink_apply_build_limits
max_workers="$MOBILELINK_GRADLE_WORKERS"
# Use seconds since 2025-01-01 UTC in CI or when bumping; reuse local versionCode to preserve Gradle cache.
version_code_file="$android_dir/.mobilelink-version-code"
if [[ -z "${MOBILELINK_ANDROID_VERSION_CODE:-}" ]]; then
  if [[ "${GITHUB_ACTIONS:-}" == "true" || "${MOBILELINK_BUMP_VERSION_CODE:-0}" == "1" || ! -f "$version_code_file" ]]; then
    MOBILELINK_ANDROID_VERSION_CODE="$(( $(date +%s) - 1735689600 ))"
  else
    MOBILELINK_ANDROID_VERSION_CODE="$(tr -d '[:space:]' < "$version_code_file")"
  fi
fi
export MOBILELINK_ANDROID_VERSION_CODE
source_digest=$(python3 tools/distribution/package.py --fingerprint)
prebuild_fingerprint=$(python3 - "$mobile" "$root/upstream/t3code/pnpm-lock.yaml" <<'PY'
import hashlib, os, sys
mobile, lockfile = sys.argv[1:]
h = hashlib.sha256()
for rel in ("app.config.ts", "package.json", "eas.json", "generated-uniwind-default-theme-variables.json"):
    p = os.path.join(mobile, rel)
    if os.path.isfile(p):
        h.update(rel.encode())
        with open(p, "rb") as f:
            h.update(f.read())
if os.path.isfile(lockfile):
    h.update(b"pnpm-lock.yaml")
    with open(lockfile, "rb") as f:
        h.update(f.read())
for folder in ("assets", "modules", "plugins"):
    base = os.path.join(mobile, folder)
    if not os.path.isdir(base):
        continue
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in {"build", ".gradle", ".cxx", "node_modules"})
        for name in sorted(filenames):
            if name == ".DS_Store":
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, mobile)
            h.update(rel.encode())
            with open(full, "rb") as f:
                h.update(f.read())
print(h.hexdigest())
PY
)
prebuild_stamp="$android_dir/.mobilelink-prebuild-fingerprint"
if [[ "${MOBILELINK_FORCE_PREBUILD:-0}" == "1" || ! -f "$android_dir/app/build.gradle" || ! -f "$prebuild_stamp" || "$(cat "$prebuild_stamp")" != "$prebuild_fingerprint" ]]; then
  (cd "$mobile" && node_modules/.bin/expo prebuild --platform android --no-install)
  printf '%s\n' "$prebuild_fingerprint" > "$prebuild_stamp"
else
  echo "Skipping expo prebuild (native config unchanged; set MOBILELINK_FORCE_PREBUILD=1 to force)"
fi
# Expo embeds the version code in the generated Gradle file. Keep it in sync
# even when native inputs are unchanged and prebuild was skipped.
python3 - "$android_dir/app/build.gradle" "$MOBILELINK_ANDROID_VERSION_CODE" <<'PYCODE'
from pathlib import Path
import re, sys
path, code = Path(sys.argv[1]), sys.argv[2]
if not re.fullmatch(r"[0-9]+", code) or not 3 <= int(code) <= 2100000000:
    raise SystemExit("Invalid Android version code")
source = path.read_text()
updated, count = re.subn(r"(?m)^( +versionCode +)[0-9]+$", lambda match: match[1] + code, source)
if count != 1:
    raise SystemExit("Cannot locate generated Android versionCode")
if updated != source:
    path.write_text(updated)
PYCODE
printf '%s\n' "$MOBILELINK_ANDROID_VERSION_CODE" > "$version_code_file"
mobilelink_apply_gradle_limits "$android_dir" release
mobilelink_prepare_ninja_wrapper "$android_dir"
(cd "$mobile/android" && ./gradlew --no-daemon :app:assembleRelease :app:mobileLinkRuntimeInventory \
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
