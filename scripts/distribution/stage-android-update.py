"""Publish a signed Android APK to the paired Mac's local update channel."""
import argparse
from fcntl import LOCK_EX, flock
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('apk', type=Path)
apk = parser.parse_args().apk.resolve(strict=True)
sdk = os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT')
if not sdk:
    sys.exit('Set ANDROID_HOME to the Android SDK directory.')
tools = Path(sdk) / 'build-tools/37.0.0'
directory = Path(os.environ.get('MOBILECODEX_STATE') or Path.home() / '.mobilecodex') / 'updates'
directory.mkdir(parents=True, exist_ok=True, mode=0o700)
manifest = directory / 'android.json'
with TemporaryDirectory(dir=directory) as temp:
    staged = Path(temp) / 'release.apk'
    shutil.copyfile(apk, staged)
    subprocess.run([tools / 'apksigner', 'verify', staged], check=True)
    badging = subprocess.check_output([tools / 'aapt', 'dump', 'badging', staged], text=True)
    package = re.search(
        r"^package: name='io.github.daetzcoder.mobilelink' versionCode='([1-9]\d*)' versionName='(\d+\.\d+\.\d+)'",
        badging,
        re.M,
    )
    if not package or not re.search(r"^native-code: 'arm64-v8a'\s*$", badging, re.M):
        sys.exit('Expected a signed MobileLink production APK for ARM64.')
    version_code, version = package.groups()
    sha256 = hashlib.sha256()
    with staged.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha256.update(chunk)
    digest = sha256.hexdigest()
    final = directory / f'MobileLink-{version}-{version_code}-{digest}.apk'
    data = Path(temp) / 'android.json'
    data.write_text(json.dumps({'version': version, 'versionCode': int(version_code), 'sha256': digest}) + '\n')
    with (directory / '.stage.lock').open('ab') as lock:
        flock(lock, LOCK_EX)
        previous = json.loads(manifest.read_text()) if manifest.exists() else None
        if previous:
            if previous['versionCode'] > int(version_code):
                sys.exit('A newer build is already available on this Mac.')
            if previous['versionCode'] == int(version_code) and previous['sha256'] != digest:
                sys.exit('This version code already belongs to a different APK. Rebuild with a higher version code.')
        try:
            os.link(staged, final)
        except FileExistsError:
            pass
        data.replace(manifest)
print(f'MobileLink {version} ({version_code}) is available from this Mac.')
