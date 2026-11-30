#!/usr/bin/env python3
"""Exercise the private SHA-guarded candidate when explicitly supplied."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

candidate=Path(sys.argv[1]).resolve(strict=True)
spec=importlib.util.spec_from_file_location('candidate_fixture',candidate)
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp); tenant,branch=next(iter(module.BRANCHES.items()))
    source=b'synthetic evidence'; source_hash=hashlib.sha256(source).hexdigest()
    packet={'format':module.PROFILES['yclients-payroll-employee-aliases-v1'],'capturedAt':'2026-11-02T10:00:00Z','sourceEvidenceHash':source_hash,'crosswalk':[{'sourceTenant':tenant,'branchId':branch,'employeeId':'1'}]}
    packet_data=json.dumps(packet).encode(); (root/'packet.json').write_bytes(packet_data); (root/'evidence').write_bytes(source)
    profile='yclients-payroll-employee-aliases-v1'
    request={'networkId':module.NETWORK,'mode':'preview','sourceSystem':'yclients','profile':profile,'mappingVersion':profile,'packet':packet}
    request_data=json.dumps(request).encode();(root/'request.json').write_bytes(request_data)
    def entry(name,data,role=None):
        value={'path':name,'sha256':hashlib.sha256(data).hexdigest()}
        if role: value['role']=role
        return value
    job={'format':'epilaniya.payroll-source-job.v1','projectRoot':str(module.PRODUCTION_ROOT),'networkId':module.NETWORK,'operationKeyPrefix':'synthetic:operation','requestFile':entry('request.json',request_data),'attachments':[entry('packet.json',packet_data,'packet'),entry('evidence',source,'source')],'captureEvidence':{'capturedAt':packet['capturedAt'],'sha256':source_hash}}
    for reference in ('/srv/epilaniya/.runtime/backups/synthetic','mac-receipt:'+'a'*32):
        job['backupReference']=reference;(root/'job.json').write_text(json.dumps(job))
        env=os.environ.copy();env.pop('PYTHONPATH',None)
        result=subprocess.run([sys.executable,str(candidate),'plan','--job',str(root/'job.json')],cwd=tmp,env=env,capture_output=True,text=True)
        if result.returncode: raise AssertionError('candidate plan failed: '+result.stderr)
        assert json.loads(result.stdout)['backupReference']==reference
print('actual candidate: legacy and Mac references passed from unrelated cwd without PYTHONPATH')
