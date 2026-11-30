import test from 'node:test';
import assert from 'node:assert/strict';
import {clientSave} from '../../modules/domain/crm/clients.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../../modules/domain/contracts.mjs';
import {commandSchemaFor} from '../../modules/domain/operations/command-schema.mjs';

const sourceHash='a'.repeat(64);
const request=()=>({networkId:'100',mode:'amocrm_import_client',
 sourceSystem:'amocrm',sourceTenant:'epilaniya:amocrm:main',
 sourceYclientsClientId:'500',sourceFileSha256:sourceHash,
 fullName:'Example Alice',contacts:[{kind:'phone',value:'79000000001',primary:true}]});

function fixture(){
 const actor={superuser:true,networkId:'100'};
 const data={clients:[],contacts:[],links:[],created:[],locks:[]};
 let next=1;
 const tx={networkId:'100',
  lock:async key=>data.locks.push(key),
  list:async(handle,{where={}}={})=>{
   const records=handle==='clients'?data.clients:
    handle==='client_contacts'?data.contacts:
    handle==='external_ids'?data.links:[];
   return records.filter(row=>Object.entries(where).every(([key,value])=>String(row[key])===String(value)));
  },
  get:async(handle,id)=>handle==='clients'?data.clients.find(row=>row.recordID===id):null,
  create:async(handle,fields)=>{
   const row={recordID:String(next++),module:handle,network_id:'100',...fields};
   data.created.push(row);
   if(handle==='clients')data.clients.push(row);
   if(handle==='client_contacts')data.contacts.push(row);
   if(handle==='external_ids')data.links.push(row);
   return row;
  },
 };
 return{actor,data,tx};
}

test('WF-01 amo import atomically prepares client, phone and amo-scoped YC-ID mapping without touchpoint',async()=>{
 const f=fixture();
 const result=await clientSave(f.tx,f.actor,request());
 assert.equal(result.alreadyImported,false);
 assert.equal(result.client.full_name,'Example Alice');
 assert.deepEqual(f.data.created.map(row=>row.module),['clients','client_contacts','external_ids']);
 assert.equal(result.sourceMapping.source_system,'amocrm');
 assert.equal(result.sourceMapping.source_tenant,'epilaniya:amocrm:main');
 assert.equal(result.sourceMapping.external_id,'yc-client-id-from-amo:500');
 assert.equal(result.sourceMapping.target_record_id,result.client.recordID);
 assert.equal(f.data.contacts[0].normalized_value,'+79000000001');
 assert.equal(f.data.created.some(row=>row.module==='touchpoints'),false);
 assert.equal(f.data.locks.length>=3,true);
});

test('same source mapping and exact contact reuses client; changed name or phone fails closed',async()=>{
 const f=fixture();
 const first=await clientSave(f.tx,f.actor,request());
 const retry=request();retry.sourceFileSha256='b'.repeat(64);
 const reused=await clientSave(f.tx,f.actor,retry);
 assert.equal(reused.alreadyImported,true);
 assert.equal(reused.client.recordID,first.client.recordID);
 assert.equal(f.data.created.length,3);
 await assert.rejects(clientSave(f.tx,f.actor,{...retry,fullName:'Different Person'}),
  error=>error.code==='AMO_CLIENT_MAPPING_CONFLICT');
 await assert.rejects(clientSave(f.tx,f.actor,{...retry,contacts:[{kind:'phone',value:'79000000002',primary:true}]}),
  error=>error.code==='AMO_CLIENT_MAPPING_CONFLICT');
});

test('unmapped live phone/name and unauthorized or broadened import request cannot create client',async()=>{
 const f=fixture();
 f.data.contacts.push({client_id:'other',kind:'phone',normalized_value:'+79000000001',active:true});
 await assert.rejects(clientSave(f.tx,f.actor,request()),
  error=>error.code==='AMO_CLIENT_CONTACT_COLLISION');
 f.data.contacts.length=0;
 f.data.clients.push({recordID:'other',module:'clients',network_id:'100',
  active:true,full_name:'Alice Example'});
 await assert.rejects(clientSave(f.tx,f.actor,request()),
  error=>error.code==='AMO_CLIENT_NAME_COLLISION');
 f.data.clients.length=0;
 await assert.rejects(clientSave(f.tx,{...f.actor,superuser:false},request()),
  error=>error.code==='ROLE_FORBIDDEN');
 await assert.rejects(clientSave(f.tx,f.actor,{...request(),sourceId:'1'}),
  error=>error.code==='AMO_CLIENT_IMPORT_CONTEXT_INVALID');
 assert.equal(f.data.created.length,0);
});

test('ordinary WF-01 remains unchanged and published schema exposes exact import fields',async()=>{
 const f=fixture();
 const ordinary=await clientSave(f.tx,f.actor,{fullName:'Ordinary Person',
  contacts:[{kind:'phone',value:'79000000003',primary:true}]});
 assert.equal(ordinary.client.full_name,'Ordinary Person');
 assert.deepEqual(f.data.created.map(row=>row.module),['clients','client_contacts']);
 const schema=WORKFLOW_INPUT_SCHEMAS['WF-01'];
 assert.deepEqual(schema.properties.mode.enum,['amocrm_import_client','category_add','category_revoke','name_classification','bonus_adjust','bonus_issue']);
 assert.equal(schema.properties.sourceYclientsClientId.pattern,'^[0-9]+$');
 const importRule=schema.allOf.find(rule=>rule.if?.properties?.mode?.const==='amocrm_import_client');
 assert.equal(importRule.then.properties.sourceTenant.const,'epilaniya:amocrm:main');
 for(const who of [{superuser:true},{superuser:false}]){
  const interactive=commandSchemaFor(who,'WF-01',schema);
  for(const key of ['mode','sourceTenant','sourceYclientsClientId','sourceFileSha256','cardId','cardTypeId','direction','amountMinor'])
   assert.equal(interactive.properties[key],undefined);
  assert.equal(Boolean(interactive.allOf?.some(rule=>['amocrm_import_client','bonus_adjust','bonus_issue'].includes(rule.if?.properties?.mode?.const))),false);
 }
});
