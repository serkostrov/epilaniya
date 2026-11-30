import test from 'node:test';
import assert from 'node:assert/strict';
import {editVisit} from '../../modules/domain/visits/visit-edit.mjs';
import {moveOrCancel,visitTransition} from '../../modules/domain/visits/booking.mjs';
import {definitions} from '../../modules/domain/config.mjs';

const errorCode=code=>error=>error.code===code;
function fixture(){
 const data=Object.fromEntries(Object.keys(definitions).map(handle=>[handle,[]]));
 const add=(module,id,fields)=>{const row={module,recordID:id,revision:1,network_id:'1',...fields};data[module].push(row);return row;};
 add('clients','40',{active:true,full_name:'Анна'});
 add('employees','30',{full_name:'Мария',status:'active'});
 add('branches','10',{timezone:'Europe/Moscow'});
 add('employee_branches','31',{branch_id:'10',employee_id:'30',valid_from:'2026-01-01',active:true});
 add('lifecycle_states','50',{entity_kind:'visit',code:'booked',active:true,occupies_slot:true,counts_as_attended:false});
 add('lifecycle_states','51',{entity_kind:'visit',code:'arrived',active:true,occupies_slot:false,counts_as_attended:true});
 const visit=add('visits','20',{branch_id:'10',client_id:'40',employee_id:'30',starts_at:'2026-10-01T09:00:00.000Z',state_id:'50',source_legacy_visit_id:'21'});
 add('visit_items','22',{visit_id:'20',name_snapshot:'Процедура',final_amount_minor:'90000'});
 const writes=[],locks=[],audit=[],events=[],queries=[];let id=100;
 const tx={networkId:'1',operationId:'5',
  async get(module,id,options={}){events.push({get:module,id,locked:Boolean(options.lock)});const row=data[module].find(row=>row.recordID===id);assert.ok(row,`${module}/${id}`);return structuredClone(row);},
  async list(module,{where={}}={}){return data[module].filter(row=>Object.entries(where).every(([field,value])=>String(row[field])===String(value))).map(row=>structuredClone(row));},
  async lock(key){locks.push(key);events.push({lock:key});},
  async query(sql,args){queries.push({sql,args});if(sql.startsWith('INSERT INTO epilaniya_slot_locks'))writes.push({slot:args});return{rows:[],rowCount:0};},
  async create(module,fields){const row=add(module,String(id++),fields);writes.push({module,fields});return structuredClone(row);},
  async update(module,id,fields,options={}){const row=data[module].find(row=>row.recordID===id);if(options.expectedRevision!==undefined)assert.equal(row.revision,options.expectedRevision);Object.assign(row,fields,{revision:row.revision+1});writes.push({module,id,fields});return structuredClone(row);},
  async audit(...args){audit.push(args);},
 };
 const actor={id:'7',networkId:'1',branches:['10'],superuser:true};
 const request={networkId:'1',mode:'edit',visitId:'20',expectedRevision:1,reason:'Уточнение записи',patch:{}};
 return{tx,actor,request,data,add,visit,writes,locks,audit,events,queries};
}

test('known end reserves the ordinary interval and persists audited revision without a guessed booking policy',async()=>{
 const f=fixture();const result=await editVisit(f.tx,f.actor,{...f.request,patch:{endsAt:'2026-10-01T10:00:00Z',note:'Уточнено'}});
 assert.equal(result.visit.revision,2);assert.equal(result.visit.ends_at,'2026-10-01T10:00:00.000Z');assert.equal(result.visit.duration_minutes,'60');
 assert.equal(result.visit.booking_policy_id,undefined);assert.equal(result.visit.payment_state,undefined);
 assert.equal(f.data.reservations.length,1);assert.equal(f.data.reservations[0].state,'confirmed');
 assert.ok(f.locks.includes('visit-day-integrity:1'));assert.ok(f.locks.includes('slot:1:employee:30'));assert.ok(f.locks.includes('client:1:40'));
 assert.equal(f.audit[0][2],'correct');assert.equal(f.audit[0][5],'Уточнение записи');
});

test('attendance correction updates client statistics without creating deliveries or payments',async()=>{
 const f=fixture();await editVisit(f.tx,f.actor,{...f.request,patch:{stateId:'51'}});
 assert.equal(f.data.client_metrics[0].visits_count,'1');assert.equal(f.data.client_metrics[0].first_visit_at,f.visit.starts_at);
 assert.equal(f.data.service_deliveries.length,0);assert.equal(f.data.money_movements.length,0);
});

test('unknown client/employee/end may remain unknown and edits do not synthesize a reservation',async()=>{
 const f=fixture();f.visit.client_id=null;f.visit.employee_id=null;
 const result=await editVisit(f.tx,f.actor,{...f.request,patch:{note:'Звонок после 17:00'}});
 assert.equal(result.visit.client_id,null);assert.equal(result.visit.employee_id,null);assert.equal(result.visit.ends_at,undefined);
 assert.equal(f.data.reservations.length,0);assert.equal(f.data.clients.length,1);
});

test('imported booked visit changes status without guessed end or financial delivery',async()=>{
 const f=fixture();f.visit.client_id=null;f.visit.employee_id=null;
 f.add('lifecycle_states','52',{entity_kind:'visit',code:'confirmed',active:true,occupies_slot:true,counts_as_attended:false});
 f.add('lifecycle_transitions','60',{entity_kind:'visit',from_state_id:'50',to_state_id:'52',action_code:'confirm',active:true,allowed_role_ids_json:[],conditions_json:[]});
 const result=await visitTransition(f.tx,f.actor,{visitId:'20',stateId:'52',actionCode:'confirm',expectedRevision:1});
 assert.equal(result.visit.state_id,'52');assert.equal(result.visit.ends_at,undefined);
 assert.equal(result.visit.client_id,null);assert.equal(result.visit.employee_id,null);
 assert.deepEqual(result.deliveries,[]);assert.equal(f.data.reservations.length,0);
 assert.equal(f.data.service_deliveries.length,0);assert.equal(f.audit[0][2],'correct');
});

test('imported no-show still requires reason and native incomplete visit stays blocked',async()=>{
 const f=fixture();f.visit.client_id=null;f.visit.employee_id=null;
 f.add('lifecycle_states','53',{entity_kind:'visit',code:'no_show',active:true,occupies_slot:false,counts_as_attended:false});
 f.add('lifecycle_transitions','61',{entity_kind:'visit',from_state_id:'50',to_state_id:'53',action_code:'no_show',active:true,allowed_role_ids_json:[],conditions_json:[{field:'reason',op:'required'}]});
 await assert.rejects(()=>visitTransition(f.tx,f.actor,{visitId:'20',stateId:'53',actionCode:'no_show',expectedRevision:1}),errorCode('TRANSITION_CONDITION'));
 assert.equal(f.writes.length,0);
 const result=await visitTransition(f.tx,f.actor,{visitId:'20',stateId:'53',actionCode:'no_show',reason:'Клиент не пришёл',expectedRevision:1});
 assert.equal(result.visit.state_id,'53');assert.equal(f.audit[0][5],'Клиент не пришёл');
 const ordinary=fixture();delete ordinary.visit.source_legacy_visit_id;
 ordinary.add('lifecycle_states','52',{entity_kind:'visit',code:'confirmed',active:true,occupies_slot:true,counts_as_attended:false});
 ordinary.add('lifecycle_transitions','60',{entity_kind:'visit',from_state_id:'50',to_state_id:'52',action_code:'confirm',active:true,allowed_role_ids_json:[],conditions_json:[]});
 await assert.rejects(()=>visitTransition(ordinary.tx,ordinary.actor,{visitId:'20',stateId:'52',actionCode:'confirm',expectedRevision:1}),errorCode('VISIT_DETAILS_REQUIRED'));
 assert.equal(ordinary.writes.length,0);
});

test('posted financial links prohibit identity/time/status corrections but allow a note',async()=>{
 for(const link of ['delivery','money','sale_item','product']){
  const f=fixture();
  if(link==='delivery')f.add('service_deliveries','80',{visit_id:'20'});
  if(link==='money')f.add('money_movements','81',{visit_id:'20',client_id:'40',cash_branch_id:'10',state:'posted',kind:'receipt',amount_minor:'90000'});
  if(link==='sale_item')f.data.visit_items[0].sale_item_id='90';
  if(link==='product')f.data.visit_items[0].client_product_unit_id='91';
  await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:'2026-10-02T09:00:00Z'}}),errorCode('VISIT_HAS_FINANCIAL_FACTS'));
  assert.equal(f.writes.length,0);
  assert.equal((await editVisit(f.tx,f.actor,{...f.request,patch:{note:'Комментарий'}})).visit.note,'Комментарий');
 }
});

test('stale revision, invalid interval, other branch employee and unauthorized fields fail before effects',async()=>{
 for(const [patch,expected]of [[{endsAt:'2026-10-01T08:00:00Z'},'INVALID_DURATION'],[{startsAt:'not-a-date'},'INVALID_VISIT_TIME'],[{branchId:'11'},'INVALID_VISIT_PATCH']]){
  const f=fixture();await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch}),errorCode(expected));assert.equal(f.writes.length,0);
 }
 const f=fixture();f.add('employees','33',{full_name:'Сотрудник другого филиала'});
 await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{employeeId:'33'}}),errorCode('EMPLOYEE_BRANCH_FORBIDDEN'));
 await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,expectedRevision:2,patch:{note:'Изменение'}}),errorCode('REVISION_CONFLICT'));
 assert.equal(f.writes.length,0);
});

test('ordinary booking cannot be made incomplete or bypass lifecycle actions through edit',async()=>{
 const f=fixture();delete f.visit.source_legacy_visit_id;f.visit.ends_at='2026-10-01T10:00:00.000Z';
 for(const patch of [{clientId:null},{employeeId:null},{endsAt:null},{stateId:'51'}])await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch}),errorCode('VISIT_DETAILS_REQUIRED'));
 assert.equal(f.writes.length,0);
});

function normalFixture({held=false,resource=false}={}){
 const f=fixture(),start=new Date(Date.now()+3*86400000);start.setUTCHours(9,0,0,0);
 const at=minutes=>new Date(start.getTime()+minutes*60000).toISOString();
 delete f.visit.source_legacy_visit_id;
 Object.assign(f.visit,{starts_at:at(0),ends_at:at(60),duration_minutes:'60',booking_policy_id:'80'});
 f.data.employee_branches[0].can_receive_visits=true;
 f.add('booking_policies','80',{publication_state:'published',effective_from:'2020-01-01T00:00:00.000Z',branch_ids:['10'],confirmation_required:held,hold_minutes:'20',reschedule_cutoff_minutes:'0',minimum_notice_minutes:'0',booking_horizon_days:'365'});
 f.add('work_intervals','81',{branch_id:'10',employee_id:'30',kind:'work',starts_at:at(-60),ends_at:at(480)});
 Object.assign(f.data.visit_items[0],{service_id:'90',quantity:'1',duration_minutes:'60'});
 f.add('services','90',{active:true,requires_resource:resource,resource_type_ids:resource?['61']:[]});
 f.add('service_offers','91',{service_id:'90',branch_id:'10',active:true});
 f.add('employee_services','92',{employee_id:'30',branch_id:'10',service_id:'90',active:true});
 const expiry=held?new Date(Date.now()+10*60000).toISOString():null;
 f.add('reservations','70',{visit_id:'20',branch_id:'10',employee_id:'30',starts_at:at(0),ends_at:at(60),state:held?'held':'confirmed',hold_expires_at:expiry});
 if(resource){
  f.visit.resource_id='60';f.data.visit_items[0].resource_id='60';
  f.add('resources','60',{branch_id:'10',active:true,type_id:'61'});
  f.add('work_intervals','82',{branch_id:'10',resource_id:'60',kind:'work',starts_at:at(-60),ends_at:at(480)});
  f.add('reservations','71',{visit_id:'20',branch_id:'10',resource_id:'60',starts_at:at(0),ends_at:at(60),state:held?'held':'confirmed',hold_expires_at:expiry});
 }
 const secondEmployee=()=>{
  f.add('employees','32',{full_name:'Другой сотрудник',status:'active'});
  f.add('employee_branches','33',{employee_id:'32',branch_id:'10',active:true,can_receive_visits:true,valid_from:'2020-01-01'});
  f.add('work_intervals','83',{branch_id:'10',employee_id:'32',kind:'work',starts_at:at(-60),ends_at:at(480)});
 };
 return{...f,at,expiry,secondEmployee};
}

const operatorWithoutDuration=f=>({...f.actor,superuser:false,access:{readableModules:['visits','lifecycle_states','employees','clients'],operations:[],allEmployees:true}});

test('posted sale and a payment linked through a visit sale prohibit fact edits but preserve note editing',async()=>{
 for(const saleState of ['posted','cancelled']){
  const f=fixture();
  f.add('sales','80',{visit_id:'20',client_id:'40',branch_id:'10',state:saleState,total_minor:'90000'});
  f.add('money_movements','81',{sale_id:'80',client_id:'40',cash_branch_id:'10',state:'posted',kind:'receipt',amount_minor:'90000'});
  for(const patch of [{startsAt:'2026-10-02T09:00:00Z'},{clientId:null},{stateId:'51'}])
   await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch}),errorCode('VISIT_HAS_FINANCIAL_FACTS'));
  assert.equal(f.writes.length,0);
  assert.equal((await editVisit(f.tx,f.actor,{...f.request,patch:{note:'Уточнение комментария'}})).visit.note,'Уточнение комментария');
 }
});

test('start-only edit cannot change a known duration without manual-duration permission',async()=>{
 for(const source of [false,true]){
  const f=normalFixture();if(source)f.visit.source_legacy_visit_id='21';
  await assert.rejects(()=>editVisit(f.tx,operatorWithoutDuration(f),{...f.request,patch:{startsAt:f.at(15)}}),errorCode('ROLE_FORBIDDEN'));
  assert.equal(f.visit.duration_minutes,'60');assert.equal(f.writes.length,0);
 }
 const f=normalFixture();
 const result=await editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:f.at(15)}});
 assert.equal(result.visit.duration_minutes,'45');assert.equal(result.visit.ends_at,f.at(60));
});

test('an unknown duration remains unknown when a source start is corrected without duration permission',async()=>{
 const f=fixture();const result=await editVisit(f.tx,operatorWithoutDuration(f),{...f.request,patch:{startsAt:'2026-10-02T09:00:00Z'}});
 assert.equal(result.visit.ends_at,undefined);assert.equal(result.visit.duration_minutes,undefined);
 assert.equal(f.data.reservations.length,0);
});

test('normal time editing retains reservation IDs, state, exact TTL, policy and resource set',async()=>{
 for(const held of [false,true]){
  const f=normalFixture({held,resource:true});
  const result=await editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:f.at(30),endsAt:f.at(90)}});
  assert.equal(result.visit.booking_policy_id,'80');assert.equal(result.visit.state_id,'50');
  assert.equal(result.visit.duration_minutes,'60');assert.equal(result.visit.resource_id,'60');
  assert.deepEqual(f.data.reservations.map(row=>row.recordID),['70','71']);
  assert.deepEqual(f.data.reservations.map(row=>[row.employee_id??null,row.resource_id??null]),[['30',null],[null,'60']]);
  for(const row of f.data.reservations){assert.equal(row.state,held?'held':'confirmed');assert.equal(row.hold_expires_at,f.expiry);assert.equal(row.starts_at,f.at(30));assert.equal(row.ends_at,f.at(90));}
  const inserts=f.queries.filter(row=>row.sql.startsWith('INSERT INTO epilaniya_slot_locks')).map(row=>row.args);
  assert.deepEqual(inserts.map(args=>[args[0],args[3],args[4],args[5],args[6]]),[['70','employee:30',f.at(30),f.at(90),f.expiry],['71','resource:60',f.at(30),f.at(90),f.expiry]]);
 }
});

test('staff can move or edit a widget booking to 17:13 after day 34 and preserve its reservations',async()=>{
 for(const mode of ['move','edit','form']){
  const f=normalFixture({resource:true});
  const startsAt=f.at(60*1440+5*60+13),endsAt=f.at(60*1440+6*60+13);
  f.visit.origin='widget';
  Object.assign(f.data.booking_policies[0],{slot_step_minutes:'15',booking_horizon_days:'34'});
  for(const [index,interval] of f.data.work_intervals.slice().entries()){
   f.add('work_intervals',String(150+index),{...interval,starts_at:f.at(60*1440),ends_at:f.at(60*1440+8*60)});
  }
  const invoke=(start,end)=>moveOrCancel(f.tx,f.actor,mode==='move'
   ?{...f.request,mode,startsAt:start}
   :{...f.request,patch:{startsAt:start,endsAt:end},...(mode==='form'?{items:[{serviceId:'90',visitItemId:'22'}]}:{})});
  await assert.rejects(()=>invoke(startsAt.replace('.000Z','.500Z'),endsAt.replace('.000Z','.500Z')),errorCode('SLOT_STEP'));
  assert.equal(f.writes.length,0);
  if(mode==='form'){
   f.tx.module=()=>({table:'compose_record',moduleID:'95'});
   f.tx.registry={namespaceID:'96'};
   f.data.services[0].base_price_minor='90000';
   f.data.visit_items[0].base_unit_price_minor='90000';
  }
  const {visit}=await invoke(startsAt,endsAt);
  assert.equal(visit.starts_at,startsAt);
  assert.equal(visit.ends_at,endsAt);
  assert.equal(visit.duration_minutes,'60');
  assert.equal(visit.booking_policy_id,'80');
  const reserved=f.data.reservations.filter(row=>row.state!=='released');
  assert.deepEqual(reserved.map(row=>row.employee_id??row.resource_id).sort(),['30','60']);
  assert.ok(reserved.every(row=>row.starts_at===startsAt&&row.ends_at===endsAt));
 }
});

test('move and direct time edit retain the configured horizon for series and imports',async()=>{
 for(const visitFields of [{series_id:'21'},{origin:'import'},{origin:'integration'}]){
  const f=normalFixture();
  Object.assign(f.visit,visitFields);
  f.data.booking_policies[0].booking_horizon_days='34';
  const startsAt=f.at(60*1440),endsAt=f.at(60*1440+60);
  await assert.rejects(()=>moveOrCancel(f.tx,f.actor,{...f.request,mode:'move',startsAt}),errorCode('BOOKING_HORIZON'));
  await assert.rejects(()=>moveOrCancel(f.tx,f.actor,{...f.request,patch:{startsAt,endsAt}}),errorCode('BOOKING_HORIZON'));
  assert.equal(f.writes.length,0);
 }
});

test('normal employee edit requires service skills and updates only its employee reservation',async()=>{
 const f=normalFixture({held:true,resource:true});f.secondEmployee();
 await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{employeeId:'32'}}),errorCode('SERVICE_NOT_OFFERED'));
 assert.equal(f.writes.length,0);
 f.add('employee_services','93',{employee_id:'32',service_id:'90',active:true});
 const result=await editVisit(f.tx,operatorWithoutDuration(f),{...f.request,patch:{employeeId:'32'}});
 assert.equal(result.visit.employee_id,'32');assert.equal(result.visit.booking_policy_id,'80');
 assert.deepEqual(f.data.reservations.map(row=>[row.recordID,row.employee_id??null,row.resource_id??null,row.state,row.hold_expires_at]),[['70','32',null,'held',f.expiry],['71',null,'60','held',f.expiry]]);
});

test('normal editor enforces existing policy, terminal state, service/resource and working-hour checks before writes',async()=>{
 for(const [change,code]of [
  [f=>{f.data.lifecycle_states[0].is_terminal=true;},'VISIT_TERMINAL'],
  [f=>{f.data.booking_policies[0].reschedule_cutoff_minutes='999999';},'CHANGE_CUTOFF'],
  [f=>{f.data.booking_policies[0].minimum_notice_minutes='999999';},'BOOKING_HORIZON'],
  [f=>{f.data.services[0].active=false;},'SERVICE_NOT_OFFERED'],
  [f=>{f.data.service_offers[0].active=false;},'SERVICE_NOT_OFFERED'],
  [f=>{f.data.resources[0].type_id='99';},'RESOURCE_TYPE_MISMATCH'],
  [f=>{f.data.work_intervals=[];},'OUTSIDE_WORK_HOURS'],
 ]){
  const f=normalFixture({resource:true});change(f);
  await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:f.at(15)}}),errorCode(code));assert.equal(f.writes.length,0);
 }
});

test('expired or absent normal reservations cannot be revived and a mismatched resource set fails closed',async()=>{
 for(const [change,code]of [
  [f=>{f.data.reservations.forEach(row=>row.hold_expires_at=new Date(Date.now()-60000).toISOString());},'HOLD_EXPIRED'],
  [f=>{f.data.reservations.forEach(row=>row.state='released');},'HOLD_EXPIRED'],
  [f=>{f.data.reservations.pop();},'VISIT_RESERVATION_CONFLICT'],
  [f=>{f.data.reservations[1].resource_id='62';},'VISIT_RESERVATION_CONFLICT'],
  [f=>{f.data.reservations[0].branch_id='11';},'VISIT_RESERVATION_CONFLICT'],
  [f=>{f.data.reservations[0].starts_at=f.at(-60);},'VISIT_RESERVATION_CONFLICT'],
 ]){
  const f=normalFixture({held:true,resource:true});change(f);
  await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:f.at(15)}}),errorCode(code));assert.equal(f.writes.length,0);
 }
});

test('client locks precede the locked visit read and stale client/revision snapshots reject before writes',async()=>{
 const f=fixture();f.add('clients','2',{active:true,full_name:'Другой клиент'});
 await editVisit(f.tx,f.actor,{...f.request,patch:{clientId:'2'}});
 assert.deepEqual(f.events.slice(0,5),[{lock:'visit-day-integrity:1'},{get:'visits',id:'20',locked:false},{lock:'client:1:2'},{lock:'client:1:40'},{get:'visits',id:'20',locked:true}]);
 for(const change of [f=>{f.visit.revision++;},f=>{f.visit.client_id='2';}]){
  const f=fixture(),lock=f.tx.lock;
  f.tx.lock=async key=>{await lock(key);if(key==='client:1:40')change(f);};
  await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{note:'Комментарий'}}),errorCode('REVISION_CONFLICT'));
  assert.equal(f.writes.length,0);
 }
});

test('calendar-invalid timestamps are rejected and leap-day offsets/fractions remain exact',async()=>{
 for(const value of ['2026-02-30T09:00:00Z','2026-02-29T09:00:00+03:00','2026-04-31T09:00:00Z','2026-10-01T24:00:00Z','2026-10-01T09:00:60Z','2026-10-01T09:00:00+25:00']){
  for(const field of ['startsAt','endsAt']){
   const f=fixture();await assert.rejects(()=>editVisit(f.tx,f.actor,{...f.request,patch:{[field]:value}}),errorCode('INVALID_VISIT_TIME'));assert.equal(f.writes.length,0);
  }
 }
 const f=fixture();const result=await editVisit(f.tx,f.actor,{...f.request,patch:{startsAt:'2024-02-29T12:30:00.125+03:00'}});
 assert.equal(result.visit.starts_at,'2024-02-29T09:30:00.125Z');assert.equal(result.visit.ends_at,undefined);
});

test('source corrections do not require current skills, prices, active shifts or a guessed policy',async()=>{
 const f=fixture();f.visit.starts_at='2020-02-29T09:00:00.000Z';f.data.employees[0].status='inactive';
 f.data.visit_items[0].service_id='90';f.add('services','90',{active:false,duration_minutes:'999'});
 const result=await editVisit(f.tx,f.actor,{...f.request,patch:{endsAt:'2020-02-29T10:00:00Z'}});
 assert.equal(result.visit.ends_at,'2020-02-29T10:00:00.000Z');assert.equal(result.visit.booking_policy_id,undefined);
 assert.equal(f.data.visit_items[0].final_amount_minor,'90000');assert.equal(f.data.visit_items[0].quantity,undefined);
 assert.equal(f.data.reservations[0].state,'confirmed');assert.equal(f.data.service_deliveries.length,0);assert.equal(f.data.money_movements.length,0);
});
