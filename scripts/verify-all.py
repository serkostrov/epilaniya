#!/usr/bin/env python3
"""Run the complete isolated test suite and write a compact evidence report."""
import datetime, hashlib, json, re, subprocess
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
command=['npm','run','test:all']
started=datetime.datetime.now(datetime.timezone.utc).isoformat()
result=subprocess.run(command,cwd=ROOT,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
log=ROOT/'.runtime/full-test-report.tap'
log.write_text(result.stdout)
log.chmod(0o600)
counts={name:int(value) for name,value in re.findall(r'^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$',result.stdout,re.M)}
files=sorted([*ROOT.glob('modules/**/*.mjs'),*ROOT.glob('tests/**/*.mjs')])
fingerprints={str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
proof={'startedAt':started,'checkedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),
       'command':' '.join(command),'exitCode':result.returncode,'counts':counts,
       'passed':result.returncode==0 and counts.get('fail')==0 and counts.get('skipped')==0,
       'scope':'Isolated local TEST records; no external providers or real customer data',
       'sourceHashes':fingerprints,'detailedReport':'.runtime/full-test-report.tap'}
(ROOT/'config/generated/full-test-proof.json').write_text(json.dumps(proof,ensure_ascii=False,indent=2)+'\n')
print(result.stdout)
print(json.dumps({k:v for k,v in proof.items() if k!='sourceHashes'},ensure_ascii=False,indent=2))
raise SystemExit(result.returncode or (0 if proof['passed'] else 1))
