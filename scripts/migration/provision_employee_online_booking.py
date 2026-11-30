#!/usr/bin/env python3
"""Add one optional native field while preserving every existing module field."""
import argparse
import copy
import json
import os
from pathlib import Path
import sys

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/config'))
from common import api, read_json, write_json
from generate import native_field

FIELD={'name':'online_available','label':'Онлайн-запись','logical_type':'B','required':False,'read_only':False,'required_on_publish':False,
       'notes':'Отдельно от допуска к записи администратором; отсутствие сохраняет прежнее поведение назначения.','corteza_kind':'Bool'}

def main():
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--apply',action='store_true');args=parser.parse_args()
 blueprint_path=ROOT/'config/design/04-configuration-blueprint.json';registry_path=ROOT/'config/generated/registry.json'
 blueprint=read_json(blueprint_path);registry=read_json(registry_path);entry=registry['modules']['employee_branches']
 definition=next(m for m in blueprint['module_definitions'] if m['handle']=='employee_branches')
 route=f"/compose/namespace/{registry['namespaceID']}/module/{entry['moduleID']}"
 current=api(route);existing={f['name']:f for f in current['fields']}
 if set(existing)-{f['name'] for f in definition['fields']}-{'online_available'}:raise RuntimeError('Unexpected native field drift')
 report={'moduleID':entry['moduleID'],'existingFields':len(existing),'fieldPresent':'online_available' in existing,'apply':args.apply}
 if not args.apply:print(json.dumps(report));return
 snapshots=ROOT/'.runtime/visit-end-enrichment-20260929/native-before';snapshots.mkdir(parents=True,mode=0o700,exist_ok=True)
 for name,data in [('module.json',current),('blueprint.json',blueprint),('registry.json',registry)]:
  p=snapshots/name
  if not p.exists():
   fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
   with os.fdopen(fd,'w') as out:json.dump(data,out,ensure_ascii=False,indent=2)
 if 'online_available' not in existing:
  fields=copy.deepcopy(current['fields']);fields.append(native_field(FIELD,registry))
  payload={k:current[k] for k in ['handle','name','meta','config','updatedAt'] if k in current};payload['fields']=fields
  saved=api(route,'POST',payload)
  if saved.get('issues'):raise RuntimeError('Native module reported issues')
 saved=api(route);after={f['name']:f for f in saved['fields']}
 if set(after)!=set(existing)|{'online_available'}:raise RuntimeError('Native field set changed')
 for name,field in existing.items():
  # Corteza stamps updatedAt on all fields when the module is saved.
  stable=lambda value:{key:item for key,item in value.items() if key!='updatedAt'}
  if stable(after[name])!=stable(field):raise RuntimeError(f'Existing native field changed: {name}')
 online=after['online_available']
 if online['kind']!='Bool' or online.get('isRequired') or online.get('defaultValue'):raise RuntimeError('Native field default or type differs')
 if not any(f['name']=='online_available' for f in definition['fields']):
  definition['fields'].insert(-1,FIELD.copy());blueprint['stats']['fields']+=1
 if not any(f['name']=='online_available' for f in entry['fields']):entry['fields'].insert(-1,{**FIELD,'fieldID':online['fieldID']})
 else:
  next(f for f in entry['fields'] if f['name']=='online_available')['fieldID']=online['fieldID']
 write_json(blueprint_path,blueprint);write_json(registry_path,registry)
 # Keep the generator source consistent without executing a broad regeneration.
 source_path=ROOT/'config/design/build_design.py';source=source_path.read_text()
 needle='can_receive_visits|Принимает клиентов|B!\n'
 if 'online_available|Онлайн-запись|B\n' not in source:
  if source.count(needle)!=1:raise RuntimeError('Generator source changed')
  source_path.write_text(source.replace(needle,needle+'online_available|Онлайн-запись|B\n'))
 print(json.dumps({**report,'fieldID':online['fieldID'],'existingNativeFieldsPreserved':True}))

if __name__=='__main__':main()
