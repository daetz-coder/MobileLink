#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/build-resources.sh
mobilelink_apply_build_limits
runtime="$HOME/Library/Application Support/MobileCodex/server"
label=com.mobilecodex.phone
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$runtime" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/MobileCodex"
npm ci --prefer-offline --no-audit
rsync -a scripts/ "$runtime/scripts/"
cp package.json package-lock.json server.mjs "$runtime/"
(cd "$runtime" && npm ci --prefer-offline --omit=dev --no-audit)
python3 - "$plist" "$runtime" "$(command -v node)" "$label" <<'PY'
import os, plistlib, sys
path, root, node, label = sys.argv[1:]
with open(path, 'wb') as f:
    plistlib.dump(dict(Label=label, ProgramArguments=[node,root+'/server.mjs'], WorkingDirectory=root, RunAtLoad=True, KeepAlive=True, StandardErrorPath=os.path.expanduser('~/Library/Logs/MobileCodex/server.err')),f)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl kickstart -k "$domain/$label"
else
  launchctl bootstrap "$domain" "$plist"
fi
