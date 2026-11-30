#!/usr/bin/env python3
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('validation', ROOT / 'scripts/migration/mac-backup/local-validation.py')
validation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validation)

class RuntimeRestoreTest(unittest.TestCase):
    def test_capture_and_restore_profiles_match(self):
        capture_spec = importlib.util.spec_from_file_location('capture', ROOT / 'scripts/migration/mac-backup/server-capture.py')
        capture = importlib.util.module_from_spec(capture_spec); capture_spec.loader.exec_module(capture)
        self.assertEqual(capture.REQUIRED_FILES, validation.REQUIRED_FILES)
        self.assertEqual(capture.REQUIRED_DIRS, validation.REQUIRED_DIRS)

    def test_restore_and_readback(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'runtime.tar.gz'
            with tarfile.open(archive, 'w:gz') as out:
                for name in validation.REQUIRED_DIRS:
                    entry = tarfile.TarInfo(name); entry.type = tarfile.DIRTYPE; out.addfile(entry)
                files = [(name, b'required') for name in validation.REQUIRED_FILES]
                for name, data in files + [('config/generated/registry.json', b'{}'), ('yclients-capture/inbox/entry', b'private')]:
                    entry = tarfile.TarInfo(name); entry.size = len(data)
                    out.addfile(entry, io.BytesIO(data))
            fd = os.open(archive, os.O_RDONLY)
            try:
                validation.check_tar(fd, hashlib.sha256(b'{}').hexdigest())
                with patch.object(validation.shutil, 'rmtree', wraps=validation.shutil.rmtree) as cleanup:
                    validation.restore_runtime(fd, directory)
                    restored = Path(cleanup.call_args.args[0])
                    self.assertFalse(restored.exists())
            finally:
                os.close(fd)

    def test_registry_only_is_not_a_restorable_capture(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'runtime.tar.gz'
            with tarfile.open(archive, 'w:gz') as out:
                entry = tarfile.TarInfo('config/generated/registry.json'); entry.size = 2
                out.addfile(entry, io.BytesIO(b'{}'))
            fd = os.open(archive, os.O_RDONLY)
            try:
                with self.assertRaisesRegex(ValueError, 'RUNTIME_REQUIRED_SOURCE_MISSING'):
                    validation.check_tar(fd)
            finally:
                os.close(fd)

    def test_restore_rejects_path_traversal_and_links(self):
        with tempfile.TemporaryDirectory() as directory:
            for name, kind in [('../escape', tarfile.REGTYPE), ('link', tarfile.SYMTYPE)]:
                archive = Path(directory) / 'runtime.tar.gz'
                with tarfile.open(archive, 'w:gz') as out:
                    entry = tarfile.TarInfo(name); entry.type = kind; entry.linkname = '/tmp'
                    out.addfile(entry)
                fd = os.open(archive, os.O_RDONLY)
                try:
                    with self.assertRaisesRegex(ValueError, 'RUNTIME_ARCHIVE_UNSAFE'):
                        validation.restore_runtime(fd, directory)
                finally:
                    os.close(fd)
                self.assertFalse((Path(directory).parent / 'escape').exists())

if __name__ == '__main__': unittest.main()
