#!/usr/bin/python3
"""Run reviewed installer via root python -I stdin, never from the app tree."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile

PREFIX=Path('/usr/local/libexec/epilaniya-mac-backup')
FILES={'scripts/migration/mac-backup/server-capture.py','scripts/migration/mac-backup/registry.mjs',
       'scripts/migration/mac-backup/root-launch.py','modules/domain/math.mjs','modules/domain/errors.mjs',
       'modules/domain/payroll/payroll-mac-receipt.mjs','modules/domain/payroll/payroll-backup-binding.mjs','bin/node'}

def protected(path):
    for p in [*reversed(path.parents),path]:
        st=p.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_mode&0o022: raise ValueError('UNPROTECTED_DIRECTORY')

def digest(data): return hashlib.sha256(data).hexdigest()

def main():
    if os.geteuid()!=0 or len(sys.argv)!=3 or not re.fullmatch('[a-f0-9]{64}',sys.argv[2]): raise ValueError('INVALID_ARGUMENTS')
    archive=Path(sys.argv[1]); expected=sys.argv[2]
    if not archive.is_absolute() or '..' in archive.parts: raise ValueError('ARCHIVE_PATH_INVALID')
    protected(archive.parent)
    fd=os.open(archive,os.O_RDONLY|os.O_NOFOLLOW)
    with os.fdopen(fd,'rb') as f:
        st=os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_mode&0o022 or st.st_nlink!=1: raise ValueError('ARCHIVE_UNPROTECTED')
        with tarfile.open(fileobj=f,mode='r:gz') as tar:
            members=tar.getmembers()
            if len(members)!=len(FILES)+1 or {m.name for m in members}!=FILES|{'manifest.json'} or any(not m.isfile() or m.size>200_000_000 for m in members): raise ValueError('ARCHIVE_MEMBERS_INVALID')
            content={m.name:tar.extractfile(m).read() for m in members}
    raw=content.pop('manifest.json')
    if digest(raw)!=expected: raise ValueError('MANIFEST_MISMATCH')
    manifest=json.loads(raw)
    if manifest.get('format')!='epilaniya.mac-root-runtime.v1' or set(manifest.get('files',{}))!=FILES or any(digest(content[n])!=h for n,h in manifest['files'].items()): raise ValueError('CONTENT_MISMATCH')
    protected(PREFIX.parent)
    PREFIX.mkdir(mode=0o755,exist_ok=True);protected(PREFIX)
    releases=PREFIX/'releases';releases.mkdir(mode=0o755,exist_ok=True);protected(releases)
    target=releases/expected
    if target.exists(): raise ValueError('RELEASE_EXISTS')
    stage=Path(tempfile.mkdtemp(prefix='.stage-',dir=releases))
    try:
        for name,data in {**content,'manifest.json':raw}.items():
            p=stage/name;p.parent.mkdir(parents=True,exist_ok=True)
            with p.open('xb') as f: f.write(data);f.flush();os.fsync(f.fileno())
            p.chmod(0o555 if name=='bin/node' else 0o444)
        for root,dirs,files in os.walk(stage,topdown=False): os.chmod(root,0o555)
        os.rename(stage,target)
    except BaseException:
        # Leave a failed staging directory for root inspection, never publish it.
        raise
    # The verified launcher is copied before the release is activated.
    def publish(name,data,mode):
        fd,tmp=tempfile.mkstemp(prefix='.'+name+'-',dir=PREFIX)
        with os.fdopen(fd,'wb') as f: f.write(data);f.flush();os.fsync(f.fileno());os.fchmod(f.fileno(),mode)
        os.replace(tmp,PREFIX/name)
    publish('launch.py',content['scripts/migration/mac-backup/root-launch.py'],0o555)
    publish('active',(expected+'\n').encode(),0o444)
    fd=os.open(PREFIX,os.O_RDONLY|os.O_DIRECTORY);os.fsync(fd);os.close(fd)
    print('installed',expected)
if __name__=='__main__': main()
