import importlib.util
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest

MODULE = Path(__file__).resolve().parents[2] / 'scripts/deploy/build_frontend_bundle.py'
SPEC = importlib.util.spec_from_file_location('build_frontend_bundle', MODULE)
bundle = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bundle)


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.build = self.root / 'frontend/.next-build'
        self.standalone = self.build / 'standalone'
        self.write('package-lock.json', '{}')
        self.write('frontend/package-lock.json', '{"lockfileVersion":3}')
        self.write('frontend/.next-build/BUILD_ID', 'build_123\n')
        self.write('frontend/.next-build/required-server-files.json', json.dumps({
            'config': {'distDir': '.next-build', 'output': 'standalone'}}))
        self.write('frontend/.next-build/standalone/server.js', 'require("next")')
        self.write('frontend/.next-build/standalone/.next-build/BUILD_ID', 'build_123\n')
        self.write('frontend/.next-build/standalone/node_modules/next/index.js', 'module.exports={}')
        self.write('frontend/.next-build/static/a.js', 'static')
        self.write('frontend/public/logo.svg', '<svg/>')

    def write(self, path, content):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        return target

    def build_bundle(self, filename='bundle.tar.gz'):
        return bundle.build_bundle(self.root, self.root / filename, 'a' * 40, 'b' * 40)

    def test_self_contained_layout_manifest_and_reproducibility(self):
        receipt = self.build_bundle()
        self.assertEqual(receipt['sha256'], self.build_bundle('second.tar.gz')['sha256'])
        with tarfile.open(self.root / 'bundle.tar.gz') as archive:
            members = archive.getmembers()
            self.assertTrue(all(member.isfile() for member in members))
            manifest = json.load(archive.extractfile('manifest.json'))
            self.assertEqual(manifest['serverPath'], 'server.js')
            self.assertEqual(manifest['distDir'], '.next-build')
            self.assertEqual(manifest['commit'], 'a' * 40)
            self.assertEqual(manifest['tree'], 'b' * 40)
            self.assertEqual(manifest['rootLockSha256'], bundle.digest(self.root / 'package-lock.json'))
            for member in members:
                self.assertEqual(member.uid, 0)
                self.assertEqual(member.mtime, 0)
                self.assertIn(member.mode, (0o644, 0o755))
                if member.name != 'manifest.json':
                    data = archive.extractfile(member).read()
                    expected = manifest['files'][member.name]
                    self.assertEqual(expected['sha256'], bundle.hashlib.sha256(data).hexdigest())
                    self.assertEqual(expected['size'], len(data))
            self.assertEqual(set(manifest['files']), {m.name for m in members} - {'manifest.json'})
            self.assertIn('.next-build/static/a.js', manifest['files'])
            self.assertIn('.next-build/BUILD_ID', manifest['files'])
            self.assertIn('BUILD_ID', manifest['files'])
            self.assertIn('public/logo.svg', manifest['files'])

    def test_dependency_symlink_is_dereferenced(self):
        source = self.write('frontend/node_modules/example/index.js', 'dependency')
        destination = self.standalone / 'node_modules/example'
        destination.symlink_to(source.parent, target_is_directory=True)
        self.build_bundle()
        with tarfile.open(self.root / 'bundle.tar.gz') as archive:
            member = archive.getmember('node_modules/example/index.js')
            self.assertTrue(member.isfile())
            self.assertEqual(archive.extractfile(member).read(), b'dependency')

    def test_dependency_config_directory_is_allowed_and_modes_are_normalized(self):
        source = self.write('frontend/.next-build/standalone/node_modules/example/config/index.js', '{}')
        source.chmod(0o4777)
        self.build_bundle()
        with tarfile.open(self.root / 'bundle.tar.gz') as archive:
            self.assertEqual(archive.getmember('node_modules/example/config/index.js').mode, 0o755)

    def test_escape_symlink_rejected(self):
        outside = self.write('private.txt', 'private')
        (self.standalone / 'leak.txt').symlink_to(outside)
        with self.assertRaisesRegex(bundle.BundleError, 'escapes'):
            self.build_bundle()

    def test_environment_file_and_disguised_environment_link_rejected(self):
        for name in ('.env', '.env.production', 'frontend.env', 'signing.key'):
            with self.subTest(name=name):
                source = self.standalone / name
                source.write_text('secret=value')
                with self.assertRaisesRegex(bundle.BundleError, 'private runtime'):
                    self.build_bundle()
                source.unlink()
        env = self.write('frontend/node_modules/example/.env.production', 'secret=value')
        (self.standalone / 'innocent.txt').symlink_to(env)
        with self.assertRaisesRegex(bundle.BundleError, 'private runtime'):
            self.build_bundle()

    def test_runtime_project_config_rejected(self):
        self.write('frontend/.next-build/standalone/config/generated/registry.json', '{}')
        with self.assertRaisesRegex(bundle.BundleError, 'configuration or data'):
            self.build_bundle()

    def test_nested_monorepo_server_is_rejected(self):
        (self.standalone / 'server.js').rename(self.standalone / 'nested-server.js')
        self.write('frontend/.next-build/standalone/frontend/server.js', 'server')
        with self.assertRaisesRegex(bundle.BundleError, 'nested monorepo'):
            self.build_bundle()

    def test_cycle_and_special_files_rejected(self):
        loop = self.standalone / 'loop'
        loop.symlink_to(self.standalone, target_is_directory=True)
        with self.assertRaisesRegex(bundle.BundleError, 'Cyclic'):
            self.build_bundle()
        loop.unlink()
        os.mkfifo(self.standalone / 'pipe')
        with self.assertRaisesRegex(bundle.BundleError, 'Special'):
            self.build_bundle()

    def test_build_id_distdir_and_node_must_match(self):
        with self.assertRaisesRegex(bundle.BundleError, 'Expected Node'):
            bundle.build_bundle(self.root, self.root / 'bundle.tar.gz', 'a' * 40, 'b' * 40, 'v22.0.0')
        self.write('frontend/.next-build/required-server-files.json', json.dumps({
            'config': {'distDir': '.next', 'output': 'standalone'}}))
        with self.assertRaisesRegex(bundle.BundleError, 'distDir'):
            self.build_bundle()
        self.write('frontend/.next-build/required-server-files.json', json.dumps({
            'config': {'distDir': '.next-build', 'output': 'standalone'}}))
        self.write('frontend/.next-build/standalone/.next-build/BUILD_ID', 'different')
        with self.assertRaisesRegex(bundle.BundleError, 'mismatch'):
            self.build_bundle()

    def test_duplicate_static_and_existing_output_rejected_without_clobber(self):
        duplicate = self.write('frontend/.next-build/standalone/.next-build/static/a.js', 'other')
        with self.assertRaisesRegex(bundle.BundleError, 'Duplicate'):
            self.build_bundle()
        duplicate.unlink()
        existing = self.root / 'bundle.tar.gz'
        existing.write_bytes(b'keep')
        with self.assertRaises(FileExistsError):
            self.build_bundle()
        self.assertEqual(existing.read_bytes(), b'keep')

    def test_invalid_paths_and_commit_rejected(self):
        for path in ('../escape', '/absolute', 'path/../escape', 'path\\escape', 'path//bad', 'path\nline'):
            with self.subTest(path=path), self.assertRaises(bundle.BundleError):
                bundle.safe_name(path)
        with self.assertRaisesRegex(bundle.BundleError, 'Invalid commit'):
            bundle.build_bundle(self.root, self.root / 'bundle.tar.gz', 'branch', 'b' * 40)


if __name__ == '__main__':
    unittest.main()
