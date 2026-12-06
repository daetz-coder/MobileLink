"""Assemble the verified APK, matching worktree and third-party notices."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[2]
MOBILE = ROOT / 'upstream/t3code/apps/mobile'
OUTPUT = ROOT / 'output'
PREFIX = 'MobileLink/'
NOTICE = re.compile(r'^(?:(?:third[-_ ]party[-_ ])?(?:licen[cs]es?|notices?|copying|copyright))(?:$|[._-])', re.I)


def source_files():
    if (ROOT / '.git').exists():
        result = subprocess.check_output(['git', 'ls-files', '-co', '--exclude-standard', '-z'], cwd=ROOT)
        paths = sorted(set(os.fsdecode(p) for p in result.split(b'\0') if p))
    else:
        paths = json.loads((ROOT / 'SOURCE-FILES.json').read_text())
    files = []
    for name in paths:
        path = ROOT / name
        if not path.exists() and not path.is_symlink():  # A working-tree deletion
            continue
        if not path.resolve().is_relative_to(ROOT) or any(
            part in {'.git', 'node_modules', '..', 'output'} for part in Path(name).parts
        ) or Path(name).is_absolute():
            raise ValueError(f'Unexpected source path: {name}')
        if (path.suffix.lower() in {'.jks', '.keystore', '.pem', '.p8', '.p12', '.key', '.mobileprovision'}
            or path.name in {'local.properties', 'google-services.json', 'GoogleService-Info.plist', 'pairing-key'}
            or (path.name.startswith('.env') and path.name != '.env.example')):
            raise ValueError(f'Local configuration in release inputs: {name}')
        if path.is_symlink() and (os.path.isabs(os.readlink(path)) or not path.is_file()):
            raise ValueError(f'Unportable symlink: {name}')
        if not path.is_file():
            raise ValueError(f'Expected a source file: {name}')
        files.append(name)
    return files


ARCHIVE_EXCLUDES = ('docs/showcase/', 'docs/marketing/')


def archive_files(sources):
    # 宣传媒体不是构建或合规所需源码，放进源码归档只会增大体积。
    return [name for name in sources if not name.startswith(ARCHIVE_EXCLUDES)]


def maven_licenses(artifact):
    file = Path(artifact['file'])
    group, module, version = artifact['coordinate'].split(':')
    # Gradle caches the artifact and its POM in sibling checksum directories.
    cache = file.parents[4]
    def cached_pom(g, m, v):
        return next((cache / g / m / v).glob(f'*/{m}-{v}.pom'), None)
    pom = artifact['pom'] or cached_pom(group, module, version)
    seen = set()
    while pom and pom not in seen:
        seen.add(pom)
        root = ET.parse(pom)
        licenses = [{k: item.findtext('{*}' + k) for k in ('name', 'url')}
                    for item in root.findall('./{*}licenses/{*}license')]
        if licenses:
            return licenses
        parent = root.find('./{*}parent')
        if parent is None:
            break
        pom = cached_pom(*(parent.findtext('{*}' + k) for k in ('groupId', 'artifactId', 'version')))
    return []


def android_notices(inventory):
    entries = []
    legal = {}
    for artifact in json.loads(inventory.read_text()):
        coordinate = artifact['coordinate']
        row = {'coordinate': coordinate, 'licenses': maven_licenses(artifact), 'noticeFiles': []}
        def read_notices(archive, prefix=''):
            for name in archive.namelist():
                if name.endswith('/'):
                    continue
                if NOTICE.match(Path(name).name) or name.endswith('.kotlin_builtins.license'):
                    data = archive.read(name)
                    if data:
                        digest = hashlib.sha256(data).hexdigest()
                        legal[digest] = data
                        row['noticeFiles'].append({'entry': prefix + name, 'file': digest + '.txt'})
                elif not prefix and name.endswith('.jar'):
                    with zipfile.ZipFile(io.BytesIO(archive.read(name))) as nested:
                        read_notices(nested, name + '!/')
        if zipfile.is_zipfile(artifact['file']):
            with zipfile.ZipFile(artifact['file']) as archive:
                read_notices(archive)
        entries.append(row)
    if not entries:
        raise ValueError('Empty Android runtime inventory')
    return entries, legal


def add_bytes(archive, name, data):
    info = tarfile.TarInfo(PREFIX + name)
    info.size = len(data)
    archive.addfile(info, io.BytesIO(data))


def apk_size_report(apk, entries):
    total = apk.stat().st_size
    native = sum(entry.compress_size for entry in entries if entry.filename.startswith('lib/'))
    bundle = sum(entry.compress_size for entry in entries if entry.filename == 'assets/index.android.bundle')
    dex = sum(entry.compress_size for entry in entries if re.fullmatch(r'classes\d*\.dex', entry.filename))
    resources = sum(entry.compress_size for entry in entries
                    if entry.filename == 'resources.arsc' or entry.filename.startswith('res/'))
    rows = [('APK total', total), ('Native libraries', native), ('Hermes bundle', bundle),
            ('DEX', dex), ('Android resources', resources),
            ('Other entries, ZIP metadata and signing', total - native - bundle - dex - resources)]
    return '\n'.join([
        '### Standalone ARM64 APK', '', '| Contents | APK size |', '| --- | ---: |',
        *(f'| {label} | {size / 2**20:.2f} MiB |' for label, size in rows), '',
    ])


def main():
    apk, inventory = map(Path, sys.argv[1:])
    with zipfile.ZipFile(apk) as archive:
        try:
            bundle = archive.getinfo('assets/index.android.bundle')
        except KeyError:
            raise ValueError('Missing embedded mobile client bundle') from None
        uncompressed = [entry.filename for entry in archive.infolist()
                        if entry.filename.startswith('lib/arm64-v8a/') and entry.filename.endswith('.so')
                        and entry.compress_type == zipfile.ZIP_STORED]
        if bundle.compress_type == zipfile.ZIP_STORED:
            uncompressed.append(bundle.filename)
        if uncompressed:
            raise ValueError('APK contains uncompressed native libraries or client bundle: ' + ', '.join(uncompressed))
        size_report = apk_size_report(apk, archive.infolist())
    manifest = json.loads(subprocess.check_output([
        'node', '-p', "JSON.stringify(require('./.generated/third-party-licenses'))",
    ], cwd=MOBILE))
    if not any(e['name'] == 'T3 Code (MobileLink upstream)' for e in manifest['entries']):
        raise ValueError('Missing attribution in mobile build')
    sources = source_files()
    entries, legal = android_notices(inventory)
    OUTPUT.mkdir(exist_ok=True)
    digest = hashlib.sha256(apk.read_bytes()).hexdigest()
    apk_out = OUTPUT / 'MobileLink-android-arm64.apk'
    shutil.copyfile(apk, apk_out)
    kept = archive_files(sources)
    target = OUTPUT / 'MobileLink-source.tar.gz'
    with tempfile.TemporaryDirectory(dir=OUTPUT) as temp:
        staged = Path(temp) / target.name
        with tarfile.open(staged, 'w:gz', compresslevel=6) as archive:
            for name in kept:
                archive.add(ROOT / name, PREFIX + name, recursive=False)
            archive.add(apk, PREFIX + 'android/MobileLink-android-arm64.apk')
            add_bytes(archive, 'SOURCE-FILES.json', json.dumps(kept, indent=2).encode())
            add_bytes(archive, 'licenses/mobile-notices.json', json.dumps(manifest, indent=2, ensure_ascii=False).encode())
            add_bytes(archive, 'licenses/android-runtime.json', json.dumps(entries, indent=2).encode())
            for legal_digest, data in legal.items():
                add_bytes(archive, 'licenses/android/' + legal_digest + '.txt', data)
            add_bytes(archive, 'android/SHA256SUMS', f'{digest}  MobileLink-android-arm64.apk\n'.encode())
        os.replace(staged, target)
    source_digest = hashlib.sha256(target.read_bytes()).hexdigest()
    (OUTPUT / 'SHA256SUMS').write_text(
        f'{digest}  MobileLink-android-arm64.apk\n'
        f'{source_digest}  MobileLink-source.tar.gz\n'
    )
    print(size_report)
    if summary := os.environ.get('GITHUB_STEP_SUMMARY'):
        with Path(summary).open('a', encoding='utf-8') as report:
            report.write(size_report + '\n')
    print(f'{target} ({len(kept)} source files, {len(entries)} Android artifacts)')
    print(f'{apk_out} ({apk.stat().st_size} bytes)')


if __name__ == '__main__':
    if sys.argv[1:] == ['--fingerprint']:
        digest = hashlib.sha256()
        for name in source_files():
            path = ROOT / name
            digest.update(os.fsencode(name) + b'\0')
            digest.update(str(path.lstat().st_mode).encode() + b'\0')
            digest.update(hashlib.sha256(path.read_bytes()).digest())
        print(digest.hexdigest())
    else:
        main()
