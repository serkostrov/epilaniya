import test from 'node:test';
import assert from 'node:assert/strict';
import {materializeVisits} from '../../modules/domain/visits/visit-materialization.mjs';
import {SOURCE_VISIT_STATES} from '../../modules/domain/imports/source-visit-plan.mjs';
import {encode} from '../../modules/domain/store.mjs';

const fail=code=>error=>error.code===code;
function fixture(){
 const data=new Map(),writes=[];
 const put=(module,id,values)=>{const row={recordID:id,module,revision:1,network_id:'1',...values};data.set(`${module}:${id}`,row);return row;};
 put('branches','10',{code:'YC-710247',timezone:'Europe/Moscow',active:true});
 let stateId=100;
 for(const code of Object.values(SOURCE_VISIT_STATES))put('lifecycle_states',String(stateId++),{entity_kind:'visit',code,active:true,occupies_slot:['booked','confirmed'].includes(code),counts_as_attended:code==='arrived'});
 put('employees','30',{full_name:'Мария',status:'active'});
 put('employee_branches','31',{employee_id:'30',branch_id:'10',active:true,valid_from:'2026-09-28'});
 put('clients','40',{full_name:'Анна Иванова',active:true});
 put('client_contacts','41',{kind:'phone',normalized_value:'+79991112233',client_id:'40',active:true});
 put('services','50',{name:'Процедура',active:true,duration_minutes:'90'});
 put('service_offers','51',{service_id:'50',branch_id:'10',price_minor:'999999',active:true});
 put('import_runs','60',{state:'succeeded',source_system:'yclients',source_files:['70'],source_checksums_json:{'source.xls':'b'.repeat(64)}});
 put('legacy_visits','20',{branch_id:'10',source_key:'a'.repeat(64),source_file_sha256:'b'.repeat(64),content_hash:'c'.repeat(64),starts_at_local:'2026-10-01T12:00:00',status:'Ожидание клиента',client_name:'Анна Иванова',employee_name:'Мария',source_visit_json:{phone:'89991112233'},services_json:[{service_name:'Процедура',base_price_rub:1000,final_price_rub:900}]});
 put('external_ids','61',{source_system:'yclients',source_tenant:'710247',entity_kind:'legacy_visits',external_id:'a'.repeat(64),target_module:'legacy_visits',target_record_id:'20',import_run_id:'60'});
 let next=1000;
 const tx={networkId:'1',operationId:'5',registry:{namespaceID:'1'},
  module:handle=>({table:`epilaniya_${handle}`}),
  async lock(){},async query(sql){if(sql.startsWith('SELECT v.*')){
   assert.doesNotMatch(sql,/NULLIF\([^\n]*source_legacy_visit_id/);
   return{rows:[...data.values()].filter(row=>row.module==='visits'&&row.ends_at).map(row=>({id:row.recordID,revision:row.revision,values:encode('visits',row)}))};
  }assert.match(sql,/^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE NOWAIT$/);return{rows:[]};},
  async get(module,id){const row=data.get(`${module}:${id}`);assert.ok(row,`${module}:${id}`);return structuredClone(row);},
  async list(module,{where={},limit=100000}={}){return [...data.values()].filter(row=>row.module===module&&Object.entries(where).every(([k,v])=>String(row[k])===String(v))).slice(0,limit).map(row=>structuredClone(row));},
  async create(module,values){writes.push({module,values:structuredClone(values)});return structuredClone(put(module,String(next++),values));},
  async update(module,id,values,{expectedRevision}={}){const row=data.get(`${module}:${id}`);assert.equal(row.revision,expectedRevision);Object.assign(row,values,{revision:row.revision+1});writes.push({module,id,values});return structuredClone(row);},
 };
 const actor={id:'7',networkId:'1',branches:['10'],superuser:true,allowedActions:['WF-37']};
 const request={networkId:'1',branchId:'10',sourceTenant:'710247',mode:'preview',rows:[{legacyVisitId:'20',expectedRevision:1}]};
 return{tx,actor,request,data,writes,put};
}

test('preview resolves exact identities and source prices, writes nothing',async()=>{
 const f=fixture();const result=await materializeVisits(f.tx,f.actor,f.request);
 assert.equal(f.writes.length,0);assert.equal(result.counts.visits,1);assert.equal(result.counts.items,1);
 assert.equal(result.visits[0].visit.client_id,'40');assert.equal(result.visits[0].visit.employee_id,'30');
 assert.equal(result.visits[0].items[0].service_id,'50');assert.equal(result.visits[0].items[0].final_amount_minor,'90000');
 assert.equal(result.visits[0].items[0].duration_minutes,null);assert.equal(result.visits[0].visit.ends_at,null);
});

test('apply creates one ordinary visit and item, provenance and audit; source values remain intact',async()=>{
 const f=fixture();const original=structuredClone(f.data.get('legacy_visits:20'));
 const preview=await materializeVisits(f.tx,f.actor,f.request);let backups=0;
 const result=await materializeVisits(f.tx,f.actor,{...f.request,mode:'apply',previewHash:preview.previewHash,confirm:true,backupReference:'private-backup'},{verifyBackup(){backups++;}});
 assert.equal(backups,1);assert.equal(result.visits.length,1);const id=result.visits[0].recordID;
 assert.equal(f.data.get('legacy_visits:20').visit_id,id);
 assert.deepEqual({...f.data.get('legacy_visits:20'),visit_id:undefined,revision:1},{...original,visit_id:undefined});
 assert.deepEqual(f.writes.map(write=>write.module),['import_runs','visits','visit_items','external_ids','legacy_visits']);
 assert.equal(result.visits[0].source_legacy_visit_id,'20');
 assert.equal(result.visits[0].payment_state,null);
 const item=[...f.data.values()].find(value=>value.module==='visit_items');
 assert.equal(item.quantity,null);assert.equal(item.discount_bps,null);
 assert.equal([...f.data.values()].filter(value=>['service_deliveries','money_movements','payment_allocations'].includes(value.module)).length,0);
 // A second operation key cannot manufacture a second visit or overwrite edits.
 f.data.get(`visits:${id}`).note='Исправлено администратором';f.data.get(`visits:${id}`).revision++;
 const again=await materializeVisits(f.tx,f.actor,f.request);
 assert.equal(again.counts.visits,0);assert.equal(again.counts.alreadyImported,1);
 const priorCount=f.writes.filter(write=>write.module==='visits').length;
 await materializeVisits(f.tx,f.actor,{...f.request,mode:'apply',previewHash:again.previewHash,confirm:true,backupReference:'private-backup'},{verifyBackup(){}});
 assert.equal(f.writes.filter(write=>write.module==='visits').length,priorCount);
 assert.equal(f.data.get(`visits:${id}`).note,'Исправлено администратором');
});

test('preview changes after contact, state or employee identity changes; no partial apply',async()=>{
 for(const change of [
  f=>{f.data.get('client_contacts:41').normalized_value='+79991112234';},
  f=>{f.data.get('employees:30').full_name='Другое имя';},
  f=>{f.data.get('services:50').name='Другая услуга';},
 ]){
  const f=fixture(),preview=await materializeVisits(f.tx,f.actor,f.request);change(f);
  await assert.rejects(()=>materializeVisits(f.tx,f.actor,{...f.request,mode:'apply',previewHash:preview.previewHash,confirm:true,backupReference:'private-backup'},{verifyBackup(){}}),fail('MATERIALIZATION_PREVIEW_CHANGED'));
  assert.equal(f.writes.length,0);
 }
});

test('shared contact and employee names remain unresolved instead of picking first',async()=>{
 const f=fixture();f.data.get('legacy_visits:20').client_name='Анна';
 f.put('clients','42',{full_name:'Анна Петрова',active:true});
 f.put('client_contacts','43',{kind:'phone',normalized_value:'+79991112233',client_id:'42',active:true});
 f.put('employees','32',{full_name:'Мария',status:'inactive'});
 f.put('employee_branches','33',{employee_id:'32',branch_id:'10',active:false});
 const preview=await materializeVisits(f.tx,f.actor,f.request);
 assert.equal(preview.visits[0].visit.client_id,null);assert.equal(preview.visits[0].visit.employee_id,null);
 assert.equal(preview.counts.unlinkedClients,1);assert.equal(preview.counts.unlinkedEmployees,1);
});

test('valid phone without match does not fall back to another client email; invalid phone may use email',async()=>{
 const f=fixture();const row=f.data.get('legacy_visits:20');row.source_visit_json.email='anna@example.test';
 f.put('client_contacts','44',{kind:'email',normalized_value:'anna@example.test',client_id:'40',active:true});
 row.source_visit_json.phone='+79991112234';
 assert.equal((await materializeVisits(f.tx,f.actor,f.request)).visits[0].visit.client_id,null);
 row.source_visit_json.phone='';
 assert.equal((await materializeVisits(f.tx,f.actor,f.request)).visits[0].visit.client_id,'40');
});

test('mapping, backup, version, branch, action and network gates reject before ordinary writes',async()=>{
 const cases=[
  [f=>{f.actor.allowedActions=[];},'ROLE_FORBIDDEN'],
  [f=>{f.actor.networkId='2';},'NETWORK_FORBIDDEN'],
  [f=>{f.request.sourceTenant='641454';},'MATERIALIZATION_BRANCH_MISMATCH'],
  [f=>{f.data.get('legacy_visits:20').branch_id='11';},'BRANCH_FORBIDDEN'],
  [f=>{f.data.get('legacy_visits:20').revision=2;},'REVISION_CONFLICT'],
  [f=>{f.data.get('external_ids:61').import_run_id=undefined;},'MATERIALIZATION_SOURCE_UNVERIFIED'],
  [f=>{f.data.get('import_runs:60').source_checksums_json={};},'MATERIALIZATION_SOURCE_UNVERIFIED'],
 ];
 for(const [change,code]of cases){const f=fixture();change(f);await assert.rejects(()=>materializeVisits(f.tx,f.actor,f.request),fail(code));assert.equal(f.writes.length,0);}
 const f=fixture(),preview=await materializeVisits(f.tx,f.actor,f.request);
 await assert.rejects(()=>materializeVisits(f.tx,f.actor,{...f.request,mode:'apply',previewHash:preview.previewHash,confirm:true,backupReference:'missing'}),fail('MIGRATION_BACKUP_INVALID'));
 assert.equal(f.writes.length,0);
});

test('an established interval stays protected after an imported appointment was completed by an operator',async()=>{
 const f=fixture();
 f.put('visits','90',{branch_id:'10',employee_id:'30',state_id:'100',starts_at:'2026-10-01T08:00:00.000Z',ends_at:'2026-10-01T09:00:00.000Z',source_legacy_visit_id:'19'});
 await assert.rejects(materializeVisits(f.tx,f.actor,f.request),fail('MATERIALIZATION_BOOKING_CONFLICT'));
 assert.equal(f.writes.length,0);
});
