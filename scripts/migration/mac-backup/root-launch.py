#!/usr/bin/python3
"""Root-owned fixed entry point: verify release and execute with a clean environment."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

PREFIX=Path('/usr/local/libexec/epilaniya-mac-backup')
FILES={'scripts/migration/mac-backup/server-capture.py','scripts/migration/mac-backup/registry.mjs',
       'scripts/migration/mac-backup/root-launch.py','modules/domain/math.mjs','modules/domain/errors.mjs','modules/domain/payroll/payroll-mac-receipt.mjs',
       'modules/domain/payroll/payroll-backup-binding.mjs','bin/node'}

def protected(path, directory=False):
    path=Path(path)
    if not path.is_absolute() or '..' in path.parts: raise ValueError('PATH_INVALID')
    for item in [*reversed(path.parents), path]:
        info=item.lstat()
        if info.st_uid!=0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode): raise ValueError('PATH_UNPROTECTED')
        if item != path or directory:
            if not stat.S_ISDIR(info.st_mode): raise ValueError('DIRECTORY_REQUIRED')
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: raise ValueError('FILE_REQUIRED')

def read(path):
    protected(path)
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    with os.fdopen(fd,'rb') as stream: return stream.read()

def main():
    if os.geteuid()!=0 or len(sys.argv)!=2 or sys.argv[1] not in ('capture','registry'): raise ValueError('INVALID_COMMAND')
    protected(PREFIX,True)
    release=read(PREFIX/'active').decode('ascii').strip()
    if not re.fullmatch('[a-f0-9]{64}',release): raise ValueError('RELEASE_INVALID')
    root=PREFIX/'releases'/release
    raw=read(root/'manifest.json')
    if hashlib.sha256(raw).hexdigest()!=release: raise ValueError('MANIFEST_INVALID')
    manifest=json.loads(raw)
    if manifest.get('format')!='epilaniya.mac-root-runtime.v1' or set(manifest.get('files',{}))!=FILES: raise ValueError('MANIFEST_INVALID')
    for name,expected in manifest['files'].items():
        if not re.fullmatch('[a-f0-9]{64}',expected) or hashlib.sha256(read(root/name)).hexdigest()!=expected: raise ValueError('RUNTIME_TAMPERED')
    env={'PATH':'/usr/bin:/bin','LANG':'C','HOME':'/root'}
    if sys.argv[1]=='capture':
        command=['/usr/bin/python3','-I',str(root/'scripts/migration/mac-backup/server-capture.py')]
    else:
        command=[str(root/'bin/node'),str(root/'scripts/migration/mac-backup/registry.mjs')]
    os.chdir('/')
    os.execve(command[0],command,env)
if __name__=='__main__': main()
