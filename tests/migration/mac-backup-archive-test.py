#!/usr/bin/env python3
import importlib.util
import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('capture', ROOT / 'scripts/migration/mac-backup/server-capture.py')
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)

class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / 'project'
        (self.root / '.runtime/storage/nested').mkdir(parents=True)
        (self.root / 'config/generated').mkdir(parents=True)
        (self.root / 'config/generated/registry.json').write_bytes(b'{}')
        for name in capture.REQUIRED_DIRS:
            (self.root / '.runtime' / name).mkdir(parents=True, exist_ok=True)
        for name in capture.REQUIRED_FILES:
            file = self.root / '.runtime' / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'required')
        (self.root / '.runtime/settings.json').write_bytes(b'settings')
        (self.root / '.runtime/storage/nested/item').write_bytes(b'inside')
        self.outside = self.base / 'private'
        self.outside.write_bytes(b'private secret')
        self.patch = patch.object(capture, 'ROOT', self.root)
        self.patch.start(); self.addCleanup(self.patch.stop)

    def archive(self):
        output = io.BytesIO()
        with patch.object(capture.sys, 'stdout', type('Stdout', (), {'buffer': output})()):
            capture.archive()
        return output.getvalue()

    def test_inventory_and_content(self):
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode='r:gz') as archive:
            self.assertTrue((capture.REQUIRED_FILES | capture.REQUIRED_DIRS).issubset(archive.getnames()))
            self.assertEqual(archive.extractfile('storage/nested/item').read(), b'inside')
            self.assertEqual(archive.extractfile('config/generated/registry.json').read(), b'{}')

    def test_persistent_paths_and_transient_lock(self):
        runtime = self.root / '.runtime'
        for name in ('widget-session-secret', 'yclients-capture/inbox/queued',
                     'wazzup-link-sync/journal.json', 'yclients-visit-link-ledger/ledger.json',
                     'widget-booking-20260928/staff-crosswalk.json',
                     'yclients-client-source-proof-20260926/source.jsonl',
                     'yclients-client-phone-subset-20260927/stages/710247.jsonl'):
            path = runtime / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'preserve')
        (runtime / 'wazzup-link-sync/run.lock').write_bytes(b'transient')
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode='r:gz') as archive:
            for name in ('widget-session-secret', 'yclients-capture/inbox/queued',
                         'wazzup-link-sync/journal.json', 'yclients-visit-link-ledger/ledger.json',
                         'widget-booking-20260928/staff-crosswalk.json',
                         'yclients-client-source-proof-20260926/source.jsonl',
                         'yclients-client-phone-subset-20260927/stages/710247.jsonl'):
                self.assertEqual(archive.extractfile(name).read(), b'preserve')
            self.assertNotIn('wazzup-link-sync/run.lock', archive.getnames())

    def test_missing_required_and_all_suffixed_ledgers(self):
        suffixed = {name for name in capture.REQUIRED_FILES if name.startswith('yclients-visit-link-ledger-') and name.endswith('/ledger.json')} - {'yclients-visit-link-ledger-v2/ledger.json'}
        self.assertEqual(len(suffixed), 6)
        future = self.root / '.runtime/yclients-visit-link-ledger-999999/ledger.json'
        future.parent.mkdir(); future.write_bytes(b'future')
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode='r:gz') as archive:
            self.assertEqual(archive.extractfile('yclients-visit-link-ledger-999999/ledger.json').read(), b'future')
            for name in suffixed:
                self.assertEqual(archive.extractfile(name).read(), b'required')
        (self.root / '.runtime' / sorted(suffixed)[0]).unlink()
        with self.assertRaisesRegex(RuntimeError, 'REQUIRED_SOURCE_MISSING'):
            self.archive()

    def test_file_swap_to_symlink_after_stat(self):
        real_open = os.open
        def swap(name, flags, *args, **kwargs):
            if name == 'item':
                item = self.root / '.runtime/storage/nested/item'
                item.unlink(); item.symlink_to(self.outside)
            return real_open(name, flags, *args, **kwargs)
        with patch.object(capture.os, 'open', side_effect=swap):
            with self.assertRaises(OSError): self.archive()

    def test_nested_directory_swap_to_symlink_after_stat(self):
        real_open = os.open
        def swap(name, flags, *args, **kwargs):
            if name == 'nested':
                directory = self.root / '.runtime/storage/nested'
                directory.rename(directory.with_name('moved'))
                directory.symlink_to(self.base, target_is_directory=True)
            return real_open(name, flags, *args, **kwargs)
        with patch.object(capture.os, 'open', side_effect=swap):
            with self.assertRaises(OSError): self.archive()

    def test_fifo_and_hardlink_rejected(self):
        item = self.root / '.runtime/storage/nested/item'
        item.unlink(); os.mkfifo(item)
        with self.assertRaises(RuntimeError): self.archive()
        item.unlink(); os.link(self.outside, item)
        with self.assertRaises(RuntimeError): self.archive()

    def test_registry_symlink_rejected(self):
        registry = self.root / 'config/generated/registry.json'
        registry.unlink(); registry.symlink_to(self.outside)
        with self.assertRaises(OSError): capture.read_registry()

    def test_truncation_fails(self):
        original = tarfile.TarFile.addfile
        def truncate(archive, entry, fileobj=None):
            if entry.name.endswith('/item'):
                (self.root / '.runtime/storage/nested/item').write_bytes(b'')
            return original(archive, entry, fileobj)
        with patch.object(tarfile.TarFile, 'addfile', truncate):
            with self.assertRaises(OSError): self.archive()

if __name__ == '__main__': unittest.main()
