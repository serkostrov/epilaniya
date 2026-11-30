#!/usr/bin/env python3
"""Read back actual native definitions and native export; redact private runtime token."""
import io, zipfile, hashlib
from common import *
def main():
 r=read_json(REGISTRY);ns=r['namespaceID'];secret=config()['domain_workflow_secret'];readback={'namespace':api('/compose/namespace/'+ns),'modules':{},'workflows':{},'triggers':{},'pages':{},'layouts':{},'roles':{},'permissions':{},'contextRoles':{}}
 for h,m in r['modules'].items():readback['modules'][h]=api(f"/compose/namespace/{ns}/module/{m['moduleID']}")
 triggers=api('/automation/triggers/?limit=300&disabled=1')['set']
 for code,w in r['workflows'].items():
  readback['workflows'][code]=api('/automation/workflows/'+w['workflowID']);readback['triggers'][code]=[t for t in triggers if t['workflowID']==w['workflowID']]
 for page in api(f'/compose/namespace/{ns}/page/?limit=300')['set']:
  pid=page['pageID'];readback['pages'][pid]=page;readback['layouts'][pid]=api(f'/compose/namespace/{ns}/page/{pid}/layout/')['set']
 for h,id in r['roles'].items():readback['roles'][h]=api('/system/roles/'+id)
 for role in api('/system/roles/?limit=1000')['set']:
  if role['handle'].startswith('epilaniya-scope-'):readback['contextRoles'][role['handle']]=role
  if role['handle'] not in r['roles'] and role['handle']!='authenticated' and not role['handle'].startswith('epilaniya-scope-'):continue
  readback['permissions'][role['handle']]={component:api(f"/{component}/permissions/{role['roleID']}/rules") for component in ['system','compose','automation']}
 serialized=json.dumps(readback,ensure_ascii=False).replace(secret,'__RUNTIME_DOMAIN_WORKFLOW_SECRET__');assert secret not in serialized
 write_json(ROOT/'config/generated/native-readback.json',json.loads(serialized))
 write_json(ROOT/'config/generated/native-workflows.json',{'workflows':json.loads(serialized)['workflows'],'triggers':json.loads(serialized)['triggers'],'nativeFormat':'API payloads; provision using scripts/config/apply.py workflows'})
 status,data=api(f'/compose/namespace/{ns}/export/epilaniya.zip',raw=True)
 source=zipfile.ZipFile(io.BytesIO(data));path=ROOT/'config/generated/native-export.zip';members=[]
 with zipfile.ZipFile(path,'w',compression=zipfile.ZIP_DEFLATED) as output:
  for name in source.namelist():
   content=source.read(name).replace(secret.encode(),b'__RUNTIME_DOMAIN_WORKFLOW_SECRET__');assert secret.encode() not in content
   output.writestr(name,content);members.append({'name':name,'bytes':len(content)})
 write_json(ROOT/'config/generated/native-export-manifest.json',{'source':'Corteza native namespace export API','secretRedacted':True,'requiresRuntimeSecretInjection':True,'namespaceExportOmitsWorkflows':True,'completeWorkflowReadback':'native-workflows.json','reproducibleProvisioning':'scripts/config/apply.py','sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'members':members})
 print(f'Native API readback: {len(readback["modules"])} modules, {len(readback["workflows"])} workflows, {len(readback["pages"])} pages and RBAC rules; actual native export contains {len(members)} files; runtime token redacted.')
if __name__=='__main__':main()
