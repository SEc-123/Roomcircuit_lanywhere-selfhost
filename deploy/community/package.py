#!/usr/bin/env python3
"""Build the standalone Linux service from runtime sources and pinned JS dependencies."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[2]
SITE = Path('server/community')
STATIC = (
    'LICENSE', 'common/node-catalog.json', 'compatibility/title-catalog/catalog.json',
    'compatibility/title-catalog/LICENSE.titledb', 'compatibility/title-catalog/README.md',
    'server/community/package.json', 'server/community/package-lock.json',
    'deploy/community/install-systemd.sh', 'deploy/community/install.cjs',
    'deploy/community/roomcircuit-community.service', 'deploy/community/README.md',
)
WEB = SITE / 'web'
WEB_ASSET = re.compile(r"""['"](?:/|\./)([a-z0-9][a-z0-9._-]*\.(?:html|js|css|webmanifest|svg|png|ico|woff2))['"]""")
LOCAL_REQUIRE = re.compile(r"""\brequire\(\s*['"](\.[^'"]+)['"]\s*\)""")


def source_files(root):
    # Traverse only local modules reachable from the service. In particular do
    # not archive server/relay, the entire checkout, or an existing node_modules.
    files = {name: regular(root, Path(name)) for name in STATIC}
    pending = [SITE / 'server.js', WEB / 'index.html', WEB / 'sw.js', WEB / 'licences.txt']
    while pending:
        name = pending.pop()
        if str(name) in files:
            continue
        if name.parent == WEB:
            # Include the static shell and its referenced assets, never loose
            # files that happen to be present in the developer's web folder.
            contents = regular(root, name)
            if name.suffix in {'.html', '.js', '.webmanifest', '.css'}:
                pending.extend(WEB / asset for asset in WEB_ASSET.findall(contents.decode()))
        else:
            if name.parent not in {SITE, Path('server/relay')} or name.suffix != '.js' or \
                    name == Path('server/relay/server.js') or name.name.startswith('test-'):
                raise ValueError(f'Unexpected service dependency: {name}')
            contents = regular(root, name)
            for relative in LOCAL_REQUIRE.findall(contents.decode()):
                local = Path(os.path.normpath(name.parent / relative))
                pending.append(local if local.suffix else local.with_suffix('.js'))
        files[str(name)] = contents
    return files


def regular(root, name):
    source = root / name
    if source.resolve() != source or not source.is_file():
        raise ValueError(f'Missing or unsafe package input: {name}')
    return source.read_bytes()


def dependencies(files, tmp, offline):
    for filename in ('package.json', 'package-lock.json'):
        (tmp / filename).write_bytes(files[str(SITE / filename)])
    lock = json.loads((tmp / 'package-lock.json').read_bytes())['packages']
    for name, meta in lock.items():
        if name and (not meta.get('resolved', '').startswith('https://registry.npmjs.org/') or
                     not meta.get('integrity', '').startswith('sha512-')):
            raise ValueError(f'Unpinned dependency: {name}')
    subprocess.run(['npm', 'ci', '--offline' if offline else '--prefer-offline', '--no-audit',
                    '--no-fund', '--ignore-scripts', '--omit=dev', '--no-bin-links'], cwd=tmp, check=True, stdout=sys.stderr)
    # Lucide is a build dependency. Only the generated icons and their notices
    # in web/ are served. The service does not use the CLI symlinks in .bin.
    for module in sorted((tmp / 'node_modules').iterdir()):
        if module.name in {'.package-lock.json', 'lucide-static'}:
            continue
        if module.is_symlink() or not module.is_dir() or str(module.relative_to(tmp)) not in lock:
            raise ValueError(f'Unexpected module: {module.name}')
        for item in sorted(module.rglob('*')):
            if item.is_symlink() or item.suffix == '.node':
                raise ValueError(f'Non-portable dependency: {item}')
            if not item.is_file() or item.name.startswith(('.', 'eslint.')) or item.name == 'test.js':
                continue
            if item.suffix in {'.js', '.cjs', '.mjs', '.json', '.md', '.txt'} or \
                    item.name.upper() in {'LICENSE', 'COPYING', 'NOTICE'}:
                local = item.relative_to(tmp)
                files[str(SITE / local)] = regular(tmp, local)
    for name in ('web-push', 'ws'):
        if str(SITE / 'node_modules' / name / 'package.json') not in files:
            raise ValueError(f'Missing production dependency: {name}')


def archive(files, output):
    manifest = ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n' for name, data in sorted(files.items()))
    files = {**files, 'SHA256SUMS': manifest.encode()}
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as raw:
        try:
            with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as stream, \
                    tarfile.open(mode='w|', fileobj=stream, format=tarfile.USTAR_FORMAT) as tar:
                for name, data in sorted(files.items()):
                    if not re.fullmatch(r'[A-Za-z0-9_@+.-]+(?:/[A-Za-z0-9_@+.-]+)*', name) or \
                            any(part in {'.', '..'} for part in name.split('/')):
                        raise ValueError(f'Unsafe archive filename: {name}')
                    entry = tarfile.TarInfo(name)
                    entry.mode = 0o755 if name.endswith('install-systemd.sh') else 0o644
                    entry.size = len(data)
                    tar.addfile(entry, io.BytesIO(data))
            raw.flush()
            os.replace(raw.name, output)
        finally:
            Path(raw.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--offline', action='store_true', help='require the build host npm cache')
    args = parser.parse_args()
    if args.output.is_symlink() or not str(args.output).endswith(('.tar.gz', '.tgz')):
        parser.error('Use a regular .tar.gz or .tgz output path')
    files = source_files(ROOT)
    with tempfile.TemporaryDirectory(prefix='roomcircuit-npm-') as tmp:
        dependencies(files, Path(tmp).resolve(), args.offline)
    archive(files, args.output)
    print(hashlib.sha256(args.output.read_bytes()).hexdigest(), args.output, sep='  ')


if __name__ == '__main__':
    main()
