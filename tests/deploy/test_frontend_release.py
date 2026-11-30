import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[2] / 'scripts/deploy/frontend_release.py'
SPEC = importlib.util.spec_from_file_location('frontend_release', SOURCE)
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)


class Connection:
    def __init__(self, host, port, timeout):
        assert host == '127.0.0.1'
    def request(self, method, path):
        self.path = path
    def getresponse(self):
        return SimpleNamespace(status=200 if self.path.startswith('/login') else 401,
                               read=lambda amount: b'')
    def close(self):
        pass


class Services:
    def __init__(self):
        self.calls = []
        self.domain_pid = 101
        self.frontend_pid = 202
        self.interrupt_restart = False
        self.fail_restart_once = False
        self.user = 'epilaniya'

    def run(self, *args):
        self.calls.append(args)
        if args[0] == 'show':
            pid = self.domain_pid if args[1] == 'domain.service' else self.frontend_pid
            return f'ActiveState=active\nMainPID={pid}\nUser={self.user}\n'
        if args[0] == 'restart':
            assert args[1] == 'frontend.service', 'Must never restart domain'
            if self.interrupt_restart:
                self.interrupt_restart = False
                raise KeyboardInterrupt('simulated process kill')
            if self.fail_restart_once:
                self.fail_restart_once = False
                raise release.Hold('simulated restart failure')
            self.frontend_pid += 1
        else:
            assert args == ('daemon-reload',)
        return ''


def artifact(commit='a' * 40, build_id='build_a', extra=None, manifest_change=None):
    content = {'server.js': b'console.log("frontend")', 'BUILD_ID': build_id.encode(),
               '.next-build/BUILD_ID': build_id.encode(), '.next-build/static/main.js': b'static'}
    manifest = {'format': release.FORMAT, 'commit': commit, 'tree': 'b' * 40,
                'rootLockSha256': 'c' * 64, 'frontendLockSha256': 'd' * 64,
                'nodeVersion': 'v24.19.0', 'serverPath': 'server.js', 'distDir': '.next-build',
                'buildId': build_id, 'files': {
                    name: {'sha256': hashlib.sha256(data).hexdigest(), 'size': len(data), 'mode': 0o644}
                    for name, data in content.items()}}
    if manifest_change:
        manifest_change(manifest)
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode='w:gz', format=tarfile.USTAR_FORMAT) as archive:
        for name, data in content.items():
            entry = tarfile.TarInfo(name); entry.size = len(data); entry.mode = 0o644
            archive.addfile(entry, io.BytesIO(data))
        if extra:
            entry, data = extra
            archive.addfile(entry, io.BytesIO(data) if data is not None else None)
        data = json.dumps(manifest).encode()
        entry = tarfile.TarInfo('manifest.json'); entry.mode = 0o644; entry.size = len(data)
        archive.addfile(entry, io.BytesIO(data))
    data = result.getvalue()
    header = {'action': 'install', 'commit': commit, 'sha256': hashlib.sha256(data).hexdigest(),
              'size': len(data), 'injectFailure': False}
    return header, data


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'releases'; self.root.mkdir(mode=0o755)
        self.systemd = self.base / 'systemd'; self.systemd.mkdir()
        self.environment = self.base / 'frontend.env'; self.environment.write_text('COOKIE_KEY=unchanged')
        self.blueprint = self.base / 'blueprint.json'; self.blueprint.write_text('{}')
        self.modules = self.base / 'modules'; self.modules.mkdir()
        (self.modules / 'domain.mjs').write_text('domain')
        self.launcher = self.base / 'frontend_launch.mjs'; self.launcher.write_text('// launcher')
        self.config_path = self.base / 'config.json'
        self.config = {'unit': 'frontend.service', 'domainUnit': 'domain.service', 'node': '/usr/bin/node',
                       'port': 18118, 'releaseRoot': str(self.root), 'launcher': str(self.launcher),
                       'environmentFiles': [str(self.environment), str(self.base / 'optional.env')],
                       'protectedPaths': [str(self.blueprint), str(self.modules)],
                       'reserveBytes': 512 * 1024**2}
        self.config_path.write_text(json.dumps(self.config)); self.config_path.chmod(0o644)
        for target, value in ((release, 'OWNER_UID'), (release, 'SYSTEMD_ROOT')):
            replacement = os.getuid() if value == 'OWNER_UID' else self.systemd
            manager = patch.object(target, value, replacement)
            manager.start(); self.addCleanup(manager.stop)
        manager = patch.object(release.shutil, 'disk_usage', return_value=SimpleNamespace(free=10 * 1024**3))
        manager.start(); self.addCleanup(manager.stop)
        manager = patch.object(release.http.client, 'HTTPConnection', Connection)
        manager.start(); self.addCleanup(manager.stop)
        self.services = Services()
        self.installer = self.new_installer()

    def new_installer(self):
        instance = release.Installer(self.config_path)
        instance.systemctl = self.services.run
        return instance

    def install(self, commit='a' * 40, build_id='build_a', inject=False):
        header, data = artifact(commit, build_id)
        header['injectFailure'] = inject
        return self.installer.execute(header, io.BytesIO(data))

    def test_valid_first_install_and_legacy_rollback(self):
        receipt, code = self.install()
        self.assertEqual((receipt['status'], code), ('ACTIVE', 0))
        target = self.installer.link(self.installer.current)
        self.assertEqual((Path(target) / 'BUILD_ID').read_text(), 'build_a')
        self.assertEqual(self.installer.dropin.read_bytes(), self.installer.wanted_dropin)
        self.assertFalse(self.installer.previous.exists())
        receipt, code = self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual((receipt['status'], code, receipt['buildId']), ('RESTORED', 0, 'legacy'))
        self.assertFalse(os.path.lexists(self.installer.current))
        self.assertFalse(self.installer.dropin.exists())
        self.assertTrue(Path(target).exists(), 'Retain candidate for diagnosis')
        self.assertEqual(self.environment.read_text(), 'COOKIE_KEY=unchanged')
        self.assertEqual(self.services.domain_pid, 101)

    def test_status_reports_later_backend_release_without_authorizing_rollback(self):
        self.install()
        self.services.domain_pid += 1
        (self.modules / 'domain.mjs').write_text('later backend')
        receipt, code = self.installer.execute({'action': 'status'}, io.BytesIO())
        self.assertEqual((receipt['status'], code), ('ACTIVE', 0))
        self.assertEqual(receipt['baselineDrift'], {
            'domainRestarted': True, 'changedPaths': [str(self.modules)]})
        with self.assertRaisesRegex(release.Hold, 'domain PID drift'):
            self.installer.execute({'action': 'rollback'}, io.BytesIO())

    def test_status_rejects_unmanaged_active_frontend(self):
        self.install()
        self.installer.dropin.write_text('unmanaged')
        with self.assertRaisesRegex(release.Hold, 'Active frontend drift'):
            self.installer.execute({'action': 'status'}, io.BytesIO())

    def test_installer_accepts_real_builder_output(self):
        spec = importlib.util.spec_from_file_location('bundle_builder', SOURCE.with_name('build_frontend_bundle.py'))
        builder = importlib.util.module_from_spec(spec); spec.loader.exec_module(builder)
        source = self.base / 'build-source'
        for name, data in {
            'package-lock.json': '{}', 'frontend/package-lock.json': '{}',
            'frontend/.next-build/BUILD_ID': 'real_builder',
            'frontend/.next-build/required-server-files.json': json.dumps({
                'config': {'distDir': '.next-build', 'output': 'standalone'}}),
            'frontend/.next-build/standalone/server.js': '// generated server',
            'frontend/.next-build/standalone/.next-build/BUILD_ID': 'real_builder',
            'frontend/.next-build/static/chunk.js': '// asset',
        }.items():
            target = source / name; target.parent.mkdir(parents=True, exist_ok=True); target.write_text(data)
        output = self.base / 'bundle.tar.gz'
        metadata = builder.build_bundle(source, output, 'a' * 40, 'b' * 40)
        header = {'action': 'install', 'commit': metadata['commit'], 'sha256': metadata['sha256'],
                  'size': metadata['size'], 'injectFailure': False}
        with output.open('rb') as stream:
            receipt, code = self.installer.execute(header, stream)
        self.assertEqual((receipt['status'], receipt['buildId'], code), ('ACTIVE', 'real_builder', 0))

    def test_second_install_previous_and_rollback(self):
        self.install()
        first = self.installer.link(self.installer.current)
        receipt, code = self.install('e' * 40, 'build_b')
        self.assertEqual((receipt['status'], code), ('ACTIVE', 0))
        self.assertEqual(self.installer.link(self.installer.previous), first)
        receipt, code = self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual((receipt['status'], code, receipt['buildId']), ('RESTORED', 0, 'build_a'))
        self.assertEqual(self.installer.link(self.installer.current), first)
        self.assertEqual(self.installer.dropin.read_bytes(), self.installer.wanted_dropin)
        self.assertEqual(self.installer.load()['phase'], 'RESTORED')

    def test_managed_cache_mutation_allows_rollback_but_immutable_drift_holds(self):
        self.install()
        first = Path(self.installer.link(self.installer.current))
        self.install('e' * 40, 'build_b')
        cache = first / '.next-build/cache/runtime.json'
        cache.parent.mkdir(); cache.write_text('created after snapshot')
        cache.write_text('updated runtime cache')
        receipt, code = self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual((receipt['status'], code), ('RESTORED', 0))
        self.assertEqual(self.installer.link(self.installer.current), str(first))
        self.install('f' * 40, 'build_c')
        (first / 'server.js').write_text('unexpected immutable change')
        journal = self.installer.journal.read_bytes()
        with self.assertRaisesRegex(release.Hold, 'Previous frontend drift'):
            self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual(self.installer.journal.read_bytes(), journal)

    def test_protected_legacy_build_cache_allows_fallback_but_build_drift_holds(self):
        legacy = self.base / 'legacy-frontend/.next-build'
        legacy.mkdir(parents=True); immutable = legacy / 'BUILD_ID'; immutable.write_text('legacy')
        self.config['protectedPaths'].append(str(legacy))
        self.config_path.write_text(json.dumps(self.config))
        self.installer = self.new_installer()
        self.install()
        cache = legacy / 'cache/runtime.json'; cache.parent.mkdir(); cache.write_text('runtime cache')
        receipt, code = self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual((receipt['status'], code), ('RESTORED', 0))
        self.assertFalse(os.path.lexists(self.installer.current))
        self.assertFalse(self.installer.dropin.exists())
        self.install('e' * 40, 'build_b')
        immutable.write_text('unexpected legacy build')
        journal = self.installer.journal.read_bytes()
        with self.assertRaisesRegex(release.Hold, 'Protected configuration'):
            self.installer.execute({'action': 'rollback'}, io.BytesIO())
        self.assertEqual(self.installer.journal.read_bytes(), journal)

    def test_both_next_cache_paths_have_stable_marker_and_other_cache_is_protected(self):
        app = self.base / 'fingerprint-app'; app.mkdir()
        for name in ('.next', '.next-build'):
            build = app / name; build.mkdir(); (build / 'BUILD_ID').write_text('immutable')
            app_before, build_before = release.fingerprint(app), release.fingerprint(build)
            cache = build / 'cache'; cache.mkdir(); (cache / 'runtime').write_text('mutable')
            self.assertEqual(release.fingerprint(app), app_before)
            self.assertEqual(release.fingerprint(build), build_before)
            (cache / 'runtime').unlink(); cache.rmdir()
            self.assertEqual(release.fingerprint(app), app_before)
        unrelated = app / 'cache'; unrelated.mkdir(); (unrelated / 'file').write_text('protected')
        before = release.fingerprint(app); (unrelated / 'file').write_text('changed')
        self.assertNotEqual(release.fingerprint(app), before)

    def test_controlled_failure_restores_with_nonzero_exit(self):
        self.install()
        first = self.installer.link(self.installer.current)
        receipt, code = self.install('e' * 40, 'build_b', inject=True)
        self.assertEqual((receipt['status'], code), ('RESTORED', 1))
        self.assertEqual(self.installer.link(self.installer.current), first)
        self.assertEqual(self.installer.load()['phase'], 'RESTORED')

    def test_restart_failure_restores_first_legacy_unit(self):
        self.services.fail_restart_once = True
        receipt, code = self.install()
        self.assertEqual((receipt['status'], code), ('RESTORED', 1))
        self.assertFalse(self.installer.dropin.exists())
        self.assertFalse(os.path.lexists(self.installer.current))

    def test_interrupted_switch_requires_explicit_recover(self):
        self.install()
        first = self.installer.link(self.installer.current)
        self.services.interrupt_restart = True
        with self.assertRaises(KeyboardInterrupt):
            self.install('e' * 40, 'build_b')
        self.assertEqual(self.installer.load()['phase'], 'SWITCHING')
        with self.assertRaisesRegex(release.Hold, 'Explicit recover'):
            self.install('f' * 40, 'build_c')
        self.installer = self.new_installer()
        receipt, code = self.installer.execute({'action': 'recover'}, io.BytesIO())
        self.assertEqual((receipt['status'], code), ('RESTORED', 0))
        self.assertEqual(self.installer.link(self.installer.current), first)

    def test_interruption_with_prepared_journal_restores_legacy(self):
        original = self.installer.save
        def interrupt(state, phase):
            if phase == 'SWITCHING': raise KeyboardInterrupt('before switch')
            return original(state, phase)
        self.installer.save = interrupt
        with self.assertRaises(KeyboardInterrupt): self.install()
        self.assertEqual(self.installer.load()['phase'], 'PREPARED')
        self.installer = self.new_installer()
        receipt, code = self.installer.execute({'action': 'recover'}, io.BytesIO())
        self.assertEqual((receipt['status'], code), ('RESTORED', 0))
        self.assertFalse(os.path.lexists(self.installer.current))
        self.assertFalse(self.installer.dropin.exists())

    def test_unknown_current_topology_holds_without_overwriting_journal(self):
        self.services.interrupt_restart = True
        with self.assertRaises(KeyboardInterrupt): self.install()
        state = self.installer.journal.read_bytes()
        unknown = self.root / 'unknown'; unknown.mkdir()
        release.atomic_link(self.installer.current, str(unknown))
        with self.assertRaisesRegex(release.Hold, 'Unknown current topology'):
            self.installer.execute({'action': 'recover'}, io.BytesIO())
        self.assertEqual(self.installer.journal.read_bytes(), state)

    def test_bad_sha_truncation_and_trailing_bytes_never_switch(self):
        header, data = artifact()
        for mode in ('sha', 'truncated', 'trailing'):
            with self.subTest(mode=mode):
                candidate = header.copy()
                payload = data
                if mode == 'sha': candidate['sha256'] = '0' * 64
                if mode == 'truncated': payload = data[:-1]
                if mode == 'trailing': payload += b'extra'
                with self.assertRaises(release.Hold):
                    self.installer.execute(candidate, io.BytesIO(payload))
                self.assertFalse(os.path.lexists(self.installer.current))
                self.assertFalse(self.installer.journal.exists())
        self.assertEqual(len(list(self.root.glob('release-*/FAILED.json'))), 3)

    def test_traversal_links_duplicate_and_environment_files_are_rejected(self):
        for name, kind in (('../outside', 'file'), ('/absolute', 'file'), ('.env.production', 'file'),
                           ('server.js', 'file'), ('link', 'link'), ('hard', 'hard')):
            with self.subTest(name=name):
                entry = tarfile.TarInfo(name); entry.mode = 0o644
                data = b'x'
                if kind != 'file':
                    entry.type = tarfile.SYMTYPE if kind == 'link' else tarfile.LNKTYPE
                    entry.linkname = 'server.js'; data = None
                else: entry.size = len(data)
                header, payload = artifact(extra=(entry, data))
                with self.assertRaises(release.Hold):
                    self.installer.execute(header, io.BytesIO(payload))
                self.assertFalse(os.path.lexists(self.installer.current))

    def test_status_waiting_for_eof_keeps_deadline_and_releases_lock_on_timeout(self):
        self.install()
        class StalledInput:
            def read(self, amount):
                raise release.Hold('Input/staging timeout')
        with patch.object(release.signal, 'alarm') as alarm:
            with self.assertRaisesRegex(release.Hold, 'Input/staging timeout'):
                self.installer.execute({'action': 'status'}, StalledInput())
            alarm.assert_not_called()
            receipt, code = self.installer.execute({'action': 'status'}, io.BytesIO())
            self.assertEqual((receipt['status'], code), ('ACTIVE', 0))
            alarm.assert_called_once_with(0)

    def test_manifest_file_digest_mismatch_is_rejected(self):
        header, payload = artifact(manifest_change=lambda manifest: manifest['files']['server.js'].update(sha256='0' * 64))
        with self.assertRaisesRegex(release.Hold, 'Manifest file/commit'):
            self.installer.execute(header, io.BytesIO(payload))

    def test_config_drift_during_staging_never_switches(self):
        original = self.installer.stage
        def drift(stream, header):
            result = original(stream, header)
            self.blueprint.write_text('{"changed":true}')
            return result
        self.installer.stage = drift
        with self.assertRaisesRegex(release.Hold, 'Protected configuration'):
            self.install()
        self.assertFalse(os.path.lexists(self.installer.current))
        self.assertFalse(self.installer.journal.exists())

    def test_drift_after_interruption_prevents_recovery_and_preserves_journal(self):
        self.services.interrupt_restart = True
        with self.assertRaises(KeyboardInterrupt): self.install()
        state = self.installer.journal.read_bytes()
        self.services.domain_pid += 1
        with self.assertRaisesRegex(release.Hold, 'domain PID drift'):
            self.installer.execute({'action': 'recover'}, io.BytesIO())
        self.assertEqual(self.installer.journal.read_bytes(), state)

    def test_config_symlink_writable_config_root_service_and_low_space_rejected(self):
        self.config_path.chmod(0o666)
        with self.assertRaisesRegex(release.Hold, 'Unsafe root-owned'):
            self.new_installer()
        self.config_path.chmod(0o644)
        alias = self.base / 'alias.json'; alias.symlink_to(self.config_path)
        with self.assertRaisesRegex(release.Hold, 'Unsafe root-owned'):
            release.Installer(alias)
        self.services.user = 'root'
        with self.assertRaisesRegex(release.Hold, 'app user'):
            self.installer.pid('frontend.service')
        self.services.user = 'epilaniya'
        with patch.object(release.shutil, 'disk_usage', return_value=SimpleNamespace(free=1)):
            with self.assertRaisesRegex(release.Hold, 'reserve exhausted'):
                self.install()


class InputDeadlineTest(unittest.TestCase):
    def test_main_retains_input_alarm_until_non_install_execute_reads_eof(self):
        def execute(header, stream):
            self.assertEqual(header, {'action': 'status'})
            alarm.assert_called_once_with(120)
            return {'status': 'TEST'}, 0
        fake = SimpleNamespace(execute=execute)
        with patch.object(release.os, 'geteuid', return_value=0), \
             patch.object(release, 'trusted'), patch.object(release, 'trusted_ancestors'), \
             patch.object(release, 'Installer', return_value=fake), \
             patch.object(release.signal, 'signal'), patch.object(release.signal, 'alarm') as alarm, \
             patch.object(release.sys, 'argv', ['helper']), \
             patch.object(release.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'{"action":"status"}\n'))), \
             patch.object(release.sys, 'stdout', io.StringIO()):
            self.assertEqual(release.main(), 0)
        self.assertEqual([call.args[0] for call in alarm.call_args_list], [120, 0])


if __name__ == '__main__':
    unittest.main()
