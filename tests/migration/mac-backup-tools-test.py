#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest

ROOT=Path(__file__).resolve().parents[2]
def load(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
mac=load('mac_driver','scripts/migration/mac-backup/mac-driver.py')
patch=load('patch','scripts/migration/mac-backup/prepare-executor-patch.py')
pins=load('pins','scripts/migration/mac-backup/prepare-pin-candidates.py')

class ToolTests(unittest.TestCase):
    def test_ssh_config_requires_private_files_and_safe_host(self):
        with tempfile.TemporaryDirectory() as d:
            key=Path(d)/'key';key.write_text('synthetic');key.chmod(0o600)
            config=Path(d)/'config';config.write_text(json.dumps({'host':'test-alias','identityFile':str(key)}));config.chmod(0o600)
            previous=mac.CONFIG;mac.CONFIG=config
            try:
                args=mac.ssh_args();self.assertEqual(args[-1],'test-alias');self.assertIn('StrictHostKeyChecking=yes',args)
                route=Path(d)/'route';route.write_text('Host test-alias\n  HostName example.test\n');route.chmod(0o600)
                config.write_text(json.dumps({'host':'test-alias','identityFile':str(key),'sshConfig':str(route)}))
                args=mac.ssh_args();self.assertEqual(args[1:3],['-F',str(route)]);self.assertIn('StrictHostKeyChecking=yes',args)
                route.chmod(0o644)
                with self.assertRaises(ValueError):mac.ssh_args()
                config.write_text(json.dumps({'host':'test-alias','identityFile':str(key),'sshConfig':'relative'}))
                with self.assertRaises(ValueError):mac.ssh_args()
                config.write_text(json.dumps({'host':'-oProxyCommand=bad','identityFile':str(key)}))
                with self.assertRaises(ValueError):mac.ssh_args()
                key.chmod(0o644);config.write_text(json.dumps({'host':'test-alias','identityFile':str(key)}))
                with self.assertRaises(ValueError):mac.ssh_args()
            finally:mac.CONFIG=previous
    def test_pin_source_checks_hash_and_wont_overwrite(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'source';path.write_bytes(b'synthetic')
            with self.assertRaises(ValueError):pins.source(path,'0'*64)
            target=Path(d)/'target';target.write_bytes(b'original')
            with self.assertRaises(FileExistsError):pins.save(target,b'changed')
            self.assertEqual(target.read_bytes(),b'original')
    def test_patch_reference_check_runs_without_project_import(self):
        constants=[x for x in patch.transform.__code__.co_consts if isinstance(x,str) and "\n" in x]
        old=constants[::2]
        transformed=patch.transform("\n".join(old))
        start=transformed.index("    require(")
        end=transformed.index("\n",transformed.index("'PRODUCTION_BACKUP_REFERENCE_REQUIRED')",start))
        guard=transformed[start:end]
        program=("import re\nfrom pathlib import Path\nPRODUCTION_ROOT=Path('/srv/epilaniya')\n"
                 "def require(ok, code):\n    if not ok: raise ValueError(code)\n"
                 "def check(reference):\n"+guard+"\n"
                 "check('/srv/epilaniya/.runtime/backups/test')\n"
                 "check('mac-receipt:'+'a'*32)\n"
                 "try: check('mac-receipt:bad')\nexcept ValueError: pass\nelse: raise AssertionError('invalid reference accepted')\n")
        env=os.environ.copy();env.pop('PYTHONPATH',None)
        with tempfile.TemporaryDirectory() as d:
            run=subprocess.run([sys.executable,'-c',program],cwd=d,env=env,capture_output=True,text=True)
            self.assertEqual(run.returncode,0,run.stderr)
    def test_patch_rejects_unknown_context(self):
        with self.assertRaises(ValueError):patch.transform('synthetic unrelated code')

if __name__=='__main__':unittest.main()
