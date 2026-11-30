#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
spec = importlib.util.spec_from_file_location('capture', ROOT / 'scripts/migration/mac-backup/server-capture.py')
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)

class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.runtime = self.root / '.runtime'
        self.runtime.mkdir(mode=0o700)
        self.path = self.runtime / 'environment.json'
        self.cfg = {'project_root': str(self.root), 'postgres_port': 18962,
                    'database': 'synthetic', 'database_user': 'synthetic', 'database_password': 'synthetic',
                    'auth_secret': 'synthetic', 'cookie_secret': 'synthetic', 'csrf_secret': 'synthetic',
                    'corteza_port': 18082, 'domain_port': 18083}
        self.patches = [patch.object(capture, 'ROOT', self.root), patch.object(capture.os, 'geteuid', return_value=0),
                        patch.object(capture, 'protected_directory'), patch.object(capture, 'frame'),
                        patch.object(capture.subprocess, 'run')]
        for p in self.patches: p.start()
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for p in reversed(self.patches): p.stop()
        self.tmp.cleanup()

    def assert_rejected(self):
        before = {p.name: (p.lstat().st_mode, p.read_bytes() if p.is_file() and not p.is_symlink() else None) for p in self.runtime.iterdir()}
        with self.assertRaises(RuntimeError): capture.capture()
        after = {p.name: (p.lstat().st_mode, p.read_bytes() if p.is_file() and not p.is_symlink() else None) for p in self.runtime.iterdir()}
        self.assertEqual(before, after)
        capture.subprocess.run.assert_not_called()
        capture.frame.assert_not_called()

    def test_missing_config_is_not_created(self):
        self.assert_rejected()
        self.assertFalse(self.path.exists())

    def test_invalid_configs_are_rejected(self):
        for data in (b'{', b'{}', json.dumps({**self.cfg, 'postgres_port': True}).encode()):
            self.path.write_bytes(data); self.path.chmod(0o600)
            self.assert_rejected()

    def test_symlink_and_public_permissions_are_rejected(self):
        target = self.runtime / 'target'
        target.write_text(json.dumps(self.cfg)); target.chmod(0o600)
        self.path.symlink_to(target)
        self.assert_rejected()
        self.path.unlink(); self.path.write_text(json.dumps(self.cfg)); self.path.chmod(0o644)
        self.assert_rejected()

    def test_unreadable_config_is_rejected(self):
        self.path.write_text(json.dumps(self.cfg)); self.path.chmod(0o600)
        real_open = os.open
        def deny(path, *args, **kwargs):
            if path == 'environment.json':
                raise PermissionError('synthetic')
            return real_open(path, *args, **kwargs)
        with patch.object(capture.os, 'open', side_effect=deny):
            self.assert_rejected()

    def test_foreign_file_owner_is_rejected(self):
        self.path.write_text(json.dumps(self.cfg)); self.path.chmod(0o600)
        real_fstat = os.fstat
        def wrong_owner(fd):
            info = real_fstat(fd)
            if os.path.samestat(info, self.path.stat()):
                return SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid + 10000)
            return info
        with patch.object(capture.os, 'fstat', side_effect=wrong_owner):
            self.assert_rejected()

    def test_unprotected_runtime_directory_is_rejected(self):
        self.path.write_text(json.dumps(self.cfg)); self.path.chmod(0o600)
        self.runtime.chmod(0o777)
        self.assert_rejected()

    def test_existing_config_is_read_without_changes(self):
        data = json.dumps(self.cfg).encode()
        self.path.write_bytes(data); self.path.chmod(0o600)
        env = capture.capture_environment()
        self.assertEqual(env['PGDATABASE'], 'synthetic')
        self.assertEqual(self.path.read_bytes(), data)

if __name__ == '__main__': unittest.main()
