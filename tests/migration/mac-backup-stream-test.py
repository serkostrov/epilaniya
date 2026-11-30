#!/usr/bin/env python3
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import struct
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module
receive = load('receive', 'scripts/migration/mac-backup/receive-stream.py')
validate = load('validation', 'scripts/migration/mac-backup/local-validation.py')
def frame(kind, payload):
    return kind + struct.pack('>I',len(payload)) + payload

def fixture():
    header={'captureId':'a'*32,'nonce':'b'*32}
    data=[b'synthetic database',b'synthetic runtime']
    files={name:{'sha256':hashlib.sha256(body).hexdigest(),'size':len(body)} for name,body in zip(receive.FILES,data)}
    facts={**header,'files':files}
    raw=frame(b'H',json.dumps(header).encode())
    for name,body in zip(receive.FILES,data): raw+=frame(b'D',body)+frame(b'E',name.encode())
    return raw+frame(b'F',json.dumps(facts).encode())

class StreamTests(unittest.TestCase):
    def test_complete_and_partial(self):
        with tempfile.TemporaryDirectory() as root:
            result=receive.receive(io.BytesIO(fixture()),root)
            self.assertEqual((result/'database.dump').read_bytes(),b'synthetic database')
            before=set(Path(root).iterdir())
            with self.assertRaises(ValueError): receive.receive(io.BytesIO(fixture()[:-3]),root)
            self.assertEqual(set(Path(root).iterdir()),before)
    def test_safe_tar_and_symlink_rejection(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'runtime.tar.gz'
            def make(link=False):
                with tarfile.open(path,'w:gz') as out:
                    registry=tarfile.TarInfo('config/generated/registry.json'); content=b'{}'; registry.size=len(content)
                    out.addfile(registry,io.BytesIO(content))
                    for name in validate.REQUIRED_DIRS:
                        item=tarfile.TarInfo(name); item.type=tarfile.DIRTYPE; out.addfile(item)
                    for name in validate.REQUIRED_FILES:
                        item=tarfile.TarInfo(name); item.size=1; out.addfile(item,io.BytesIO(b'x'))
                    if link:
                        item=tarfile.TarInfo('storage/link'); item.type=tarfile.SYMTYPE; item.linkname='../../etc/passwd'; out.addfile(item)
                os.chmod(path,0o600)
            make(); fd=validate.open_private(path)
            try: validate.check_tar(fd)
            finally: os.close(fd)
            make(True); fd=validate.open_private(path)
            try:
                with self.assertRaises(ValueError): validate.check_tar(fd)
            finally: os.close(fd)

if __name__=='__main__': unittest.main()
