#!/usr/bin/env python3
import importlib.util
import io
import hashlib
import sys
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
def load(name):
    spec=importlib.util.spec_from_file_location(name,ROOT/'scripts/migration/mac-backup'/f'{name}.py')
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
builder=load('build-root-runtime');capture=load('server-capture');launcher=load('root-launch');driver=load('mac-driver');installer=load('install-root-runtime')

class RuntimeTests(unittest.TestCase):
    def test_node_archive_requires_official_expected_digest(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);archive=root/'node.tar.xz';sums=root/'sums'
            with tarfile.open(archive,'w:xz') as t:
                data=b'fake';info=tarfile.TarInfo(builder.NODE_MEMBER);info.size=len(data);t.addfile(info,io.BytesIO(data))
            sums.write_text('0'*64+'  '+builder.NODE_ARCHIVE+'\n')
            with self.assertRaisesRegex(ValueError,'NODE_ARCHIVE_HASH_MISMATCH'):builder.build(archive,sums,root/'out')

    def test_install_and_launch_reject_tampered_release(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d); archive=root/'node.tar.xz'; sums=root/'sums'; bundle=root/'bundle.tar.gz'
            with tarfile.open(archive,'w:xz') as t:
                data=b'fake-node';info=tarfile.TarInfo(builder.NODE_MEMBER);info.size=len(data);t.addfile(info,io.BytesIO(data))
            sums.write_text(hashlib.sha256(archive.read_bytes()).hexdigest()+'  '+builder.NODE_ARCHIVE+'\n')
            builder.build(archive,sums,bundle)
            with tarfile.open(bundle,'r:gz') as tar: digest=hashlib.sha256(tar.extractfile('manifest.json').read()).hexdigest()
            prefix=root/'protected';prefix.mkdir()
            real_fstat=os.fstat
            def root_owned(fd):
                st=real_fstat(fd);return SimpleNamespace(st_mode=st.st_mode,st_uid=0,st_nlink=st.st_nlink)
            with patch.object(installer,'PREFIX',prefix),patch.object(installer,'protected'),patch.object(installer.os,'geteuid',return_value=0),patch.object(installer.os,'fstat',side_effect=root_owned),patch.object(sys,'argv',['installer',str(bundle),digest]):
                installer.main()
            try:
                with patch.object(launcher,'PREFIX',prefix),patch.object(launcher,'protected'),patch.object(launcher.os,'geteuid',return_value=0),patch.object(launcher.os,'execve') as execute,patch.object(launcher.os,'chdir'),patch.object(sys,'argv',['launcher','registry']):
                    launcher.main();execute.assert_called_once()
                    target=prefix/'releases'/digest/'modules/domain/math.mjs';target.chmod(0o644);target.write_text('tampered')
                    with self.assertRaisesRegex(ValueError,'RUNTIME_TAMPERED'):launcher.main()
            finally:
                for directory, _, _ in os.walk(prefix): os.chmod(directory,0o755)

    def test_service_runtime_is_never_imported(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);(root/'scripts/runtime').mkdir(parents=True)
            marker=root/'executed';(root/'scripts/runtime/runtime.py').write_text(f'open({str(marker)!r},"w").write("bad")')
            runtime=root/'.runtime';runtime.mkdir();(runtime/'environment.json').write_text('{}');(runtime/'environment.json').chmod(0o600)
            with patch.object(capture,'ROOT',root),patch.object(capture.os,'geteuid',return_value=0),patch.object(capture,'protected_directory'):
                with self.assertRaisesRegex(RuntimeError,'RUNTIME_CONFIG_INVALID'):capture.capture()
            self.assertFalse(marker.exists())

    def test_protected_rejects_writable_and_symlinks(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'item';p.write_text('x');p.chmod(0o666)
            # Mock the path-chain check's ownership to avoid requiring root in CI.
            with self.assertRaises(ValueError):launcher.protected(p)
            p.unlink();p.symlink_to('/etc/passwd')
            with self.assertRaises(ValueError):launcher.protected(p)

    def test_driver_uses_only_fixed_protected_launcher(self):
        with patch.object(driver,'ssh_args',return_value=['ssh']),patch.object(driver.subprocess,'run') as run:
            run.return_value.returncode=0;run.return_value.stdout=b'{}'
            driver.remote_registry({'action':'challenge'})
            command=run.call_args.args[0][-1]
            self.assertIn('/usr/local/libexec/epilaniya-mac-backup/launch.py registry',command)
            self.assertIn('/usr/bin/env -i',command);self.assertNotIn('/srv/epilaniya',command)

if __name__=='__main__':unittest.main()
