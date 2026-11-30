import io
import json
import os
from pathlib import Path
import runpy
import shutil
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]

class Response(io.BytesIO):
    status = 200

class WorkerReadyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); (self.root / '.runtime').mkdir()
        self.script = self.root / 'scripts/deploy/wait-ready.py'; self.script.parent.mkdir(parents=True)
        shutil.copyfile(ROOT / 'scripts/deploy/wait-ready.py', self.script)
    def credentials(self, prefix=''):
        for name,data in [('identity', {'userId':'9','networkId':'10','testOnly':False}), ('token', {'access_token':'fake-not-for-live'})]:
            p = self.root / f'.runtime/{prefix}worker-{name}.json'; p.write_text(json.dumps(data)); p.chmod(0o600)
    def run_ready(self, response, env=None):
        calls=[]
        def get(req, timeout):
            calls.append(req); return Response(json.dumps(response).encode())
        with patch.dict(os.environ, env or {}, clear=True), patch('sys.argv', [str(self.script),'domain']), patch('urllib.request.urlopen',get), patch('time.sleep'), self.assertRaises(SystemExit) as out:
            runpy.run_path(str(self.script),run_name='__main__')
        return out.exception.code,calls
    def test_default_and_production_pair_authenticate_matching_user_network(self):
        for prefix in ['', 'production-']:
            self.credentials(prefix)
            env = {} if not prefix else {'EPILANIYA_WORKER_IDENTITY_FILE':'.runtime/production-worker-identity.json','EPILANIYA_WORKER_TOKEN_FILE':'.runtime/production-worker-token.json'}
            code,calls=self.run_ready({'userId':'9','networks':['10']},env)
            self.assertEqual(code,0); self.assertEqual(len(calls),1)
    def test_other_user_or_network_does_not_mark_worker_ready(self):
        self.credentials()
        for response in [{'userId':'8','networks':['10']},{'userId':'9','networks':['other']}]:
            code,_=self.run_ready(response); self.assertEqual(code,'Dependency did not become ready')
    def test_pair_and_private_file_required_before_request(self):
        self.credentials()
        code,calls=self.run_ready({}, {'EPILANIYA_WORKER_TOKEN_FILE':'.runtime/worker-token.json'})
        self.assertEqual(code,'WORKER_PATH_PAIR_REQUIRED'); self.assertFalse(calls)
        (self.root / '.runtime/worker-token.json').chmod(0o644)
        code,calls=self.run_ready({}); self.assertEqual(code,'Dependency did not become ready'); self.assertFalse(calls)

if __name__=='__main__': unittest.main()
