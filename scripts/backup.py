#!/usr/bin/env python3
"""Private backup of this isolated local Corteza database; no restore operation."""
import hashlib,json,os,subprocess,time
from datetime import datetime,timezone
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
config=json.loads((ROOT/'.runtime/environment.json').read_text())
target=ROOT/'.runtime/backups'/datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
target.mkdir(parents=True,mode=0o700)
dump=target/'epilaniya.dump'
env=os.environ.copy();env.update(PGHOST='127.0.0.1',PGPORT=str(config['postgres_port']),PGUSER=config['database_user'],PGPASSWORD=config['database_password'],PGDATABASE=config['database'])
pg_bin=Path(os.environ.get('EPILANIYA_PG_BIN','/opt/homebrew/opt/postgresql@16/bin'))
subprocess.run([str(pg_bin/'pg_dump'),'--format=custom','--file',str(dump)],env=env,check=True,capture_output=True)
dump.chmod(0o600)
toc=subprocess.run([str(pg_bin/'pg_restore'),'--list',str(dump)],check=True,capture_output=True,text=True).stdout
hash=hashlib.sha256()
with dump.open('rb') as source:
    for block in iter(lambda:source.read(1024*1024),b''):hash.update(block)
manifest={'createdAt':datetime.now(timezone.utc).isoformat(),'database':config['database'],'postgresPort':config['postgres_port'],'file':str(dump),'size':dump.stat().st_size,'sha256':hash.hexdigest(),'archiveReadable':bool(toc),'restoreTested':False,'containsSecrets':True}
(target/'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n');(target/'manifest.json').chmod(0o600)
print(json.dumps({k:v for k,v in manifest.items() if k!='sha256'},ensure_ascii=False,indent=2))
