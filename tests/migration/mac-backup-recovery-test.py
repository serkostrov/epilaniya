#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
spec=importlib.util.spec_from_file_location('driver',ROOT/'scripts/migration/mac-backup/mac-driver.py')
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)

class RecoveryTests(unittest.TestCase):
    def test_cli_nonzero_after_lost_response_then_reuses_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);capture=root/'capture';capture.mkdir()
            harness="""import importlib.util,json,os,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('driver',sys.argv[1]);d=importlib.util.module_from_spec(spec);spec.loader.exec_module(d)
root=Path(sys.argv[2]);d.STORAGE=root
receipt={'payload':{'receiptId':'a'*32},'signature':'synthetic'}
d.attest=lambda _:receipt
def remote(value):
    stored=root/'remote.json'
    if stored.exists():
        assert json.loads(stored.read_text())==value['receipt']
        return {'receiptId':value['receipt']['payload']['receiptId']}
    stored.write_text(json.dumps(value['receipt']))
    raise TimeoutError('response lost')
d.remote_registry=remote
print(json.dumps(d.main()),flush=True)
"""
            command=[sys.executable,'-c',harness,str(ROOT/'scripts/migration/mac-backup/mac-driver.py'),str(root)]
            request={'action':'receipt','captureDirectory':str(capture),'actorId':'2','operationKey':'synthetic','request':{},'attachmentHashes':[]}
            first=subprocess.run(command,input=json.dumps(request),text=True,capture_output=True)
            self.assertNotEqual(first.returncode,0)
            pending=json.loads(first.stdout);self.assertEqual(pending['status'],'registration_pending')
            saved=Path(pending['receiptFile']);original=saved.read_bytes()
            retry=subprocess.run(command,input=json.dumps({'action':'register','receiptFile':str(saved)}),text=True,capture_output=True)
            self.assertEqual(retry.returncode,0,retry.stderr)
            lines=[json.loads(line) for line in retry.stdout.splitlines()]
            self.assertEqual([line['status'] for line in lines],['registration_pending','registered'])
            self.assertEqual(lines[-1]['receiptId'],pending['receiptId']);self.assertEqual(saved.read_bytes(),original)

    def test_lost_response_retries_identical_saved_receipt(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary); capture=root/'capture';capture.mkdir()
            receipt={'payload':{'receiptId':'a'*32},'signature':'synthetic'}
            remote={}; attempts=[]; output=io.StringIO()
            def registry(value):
                attempts.append(value['receipt'])
                key=value['receipt']['payload']['receiptId']
                if key in remote: self.assertEqual(remote[key],value['receipt'])
                remote[key]=value['receipt']
                if len(attempts)==1: raise TimeoutError('response lost')
                return {'receiptId':key}
            request={'action':'receipt','captureDirectory':str(capture),'actorId':'2','operationKey':'synthetic','request':{},'attachmentHashes':[]}
            with patch.object(driver,'STORAGE',root),patch.object(driver,'attest',return_value=receipt),patch.object(driver,'remote_registry',side_effect=registry),contextlib.redirect_stdout(output),patch('sys.stdin',io.StringIO(json.dumps(request))):
                with self.assertRaises(TimeoutError): driver.main()
            pending=json.loads(output.getvalue());self.assertEqual(pending['status'],'registration_pending')
            path=Path(pending['receiptFile']);self.assertEqual(json.loads(path.read_text()),receipt)
            self.assertEqual(pending['receiptId'],receipt['payload']['receiptId'])
            retry={'action':'register','receiptFile':str(path)}
            with patch.object(driver,'remote_registry',side_effect=registry),contextlib.redirect_stdout(io.StringIO()),patch('sys.stdin',io.StringIO(json.dumps(retry))): result=driver.main()
            self.assertEqual(result['status'],'registered');self.assertEqual(result['receiptId'],pending['receiptId'])
            self.assertEqual(attempts,[receipt,receipt]);self.assertEqual(len(remote),1)

if __name__=='__main__': unittest.main()
