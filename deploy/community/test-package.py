#!/usr/bin/env python3
import hashlib
from pathlib import Path
import tarfile
import tempfile
import unittest

import package


class TestPackage(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        for name in package.STATIC:
            self.put(name)
        self.put('server/community/server.js', "require('./local');")
        self.put('server/community/local.js', "require('../relay/core');")
        self.put('server/relay/core.js')
        self.put('server/community/web/index.html', '<script src="/app.js"></script>')
        self.put('server/community/web/sw.js', "const assets = ['/home.js'];")
        self.put('server/community/web/app.js')
        self.put('server/community/web/home.js')
        self.put('server/community/web/licences.txt')

    def put(self, name, text='test'):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def test_scope(self):
        for name in ['.env', 'app/source/mobile_link.c', 'server/relay/server.js', 'server/community/.env',
                     'server/community/state/community.sqlite', 'server/community/web/debug.log',
                     'server/community/web/.env.js', 'server/community/web/private.js', 'server/community/web/private.txt',
                     'server/community/node_modules/unlocked/index.js', 'server/community/test-devices.js']:
            self.put(name)
        files = package.source_files(self.root)
        self.assertEqual(set(files), set(package.STATIC) | {
            'server/community/server.js', 'server/community/local.js', 'server/relay/core.js',
            'server/community/web/index.html', 'server/community/web/licences.txt',
            'server/community/web/sw.js', 'server/community/web/app.js', 'server/community/web/home.js'})
        (self.root / 'server/community/web/app.js').unlink()
        with self.assertRaisesRegex(ValueError, 'Missing'):
            package.source_files(self.root)
        (self.root / 'server/community/web/app.js').symlink_to(self.root / '.env')
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            package.source_files(self.root)

    def test_reproducible_checksums_and_permissions(self):
        files = package.source_files(self.root)
        first, second = self.root / 'one.tgz', self.root / 'two.tgz'
        package.archive(files, first)
        package.archive(dict(reversed(list(files.items()))), second)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with tarfile.open(first) as package_file:
            self.assertEqual(set(package_file.getnames()), set(files) | {'SHA256SUMS'})
            manifest = package_file.extractfile('SHA256SUMS').read().decode().splitlines()
            self.assertEqual(manifest, [f'{hashlib.sha256(data).hexdigest()}  {name}'
                                        for name, data in sorted(files.items())])
            for member in package_file:
                self.assertTrue(member.isfile())
                self.assertEqual((member.uid, member.gid, member.mtime), (0, 0, 0))
                self.assertEqual(member.mode, 0o755 if member.name.endswith('.sh') else 0o644)
        with self.assertRaises(ValueError):
            package.archive({'../.env': b'private'}, first)
        self.assertEqual(first.read_bytes(), second.read_bytes())


if __name__ == '__main__':
    unittest.main()
