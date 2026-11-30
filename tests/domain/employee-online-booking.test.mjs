import assert from 'node:assert/strict';
import test from 'node:test';
import {createVisit,createVisitCore,availability} from '../../modules/domain/visits/booking.mjs';
import {staffAccess} from '../../modules/domain/operations/operations.mjs';
import {catalog,planSelection,slotCandidates} from '../../modules/public-booking/catalog.mjs';
import {publicBooking} from '../../modules/public-booking/command.mjs';

const start='2026-12-01T10:00:00.000Z', end='2026-12-01T10:30:00.000Z';
const config={id:'demo',version:'1',networkId:'1',machineActorId:'2',branchIds:['10'],serviceIds:['20'],sourceId:'30',testMode:true,consents:[]};
const actor={id:'7',networkId:'1',branches:['10'],superuser:true};
const publicInput={networkId:'1',mode:'public_booking',widgetId:'demo',branchId:'10',employeeId:'40',serviceIds:['20'],startsAt:start,customer:{firstName:'Test',phone:'+79990000000'},consents:{},configVersion:'1'};
const adminInput={branchId:'10',clientId:'60',employeeId:'40',startsAt:start,items:[{serviceId:'20'}],policyId:'50',sourceId:'30'};

function fixture(online){
 const rows={
  branches:[{recordID:'10',active:true,name:'Test',timezone:'Europe/Moscow',opening_hours_json:{weekdays:[1,2,3,4,5,6,7],from:'08:00',to:'22:00'}}],
  employees:[{recordID:'40',network_id:'1',revision:1,full_name:'Test specialist',status:'active'}],
  employee_branches:[{recordID:'41',network_id:'1',employee_id:'40',branch_id:'10',valid_from:'2020-01-01',active:true,can_receive_visits:true,...(online===undefined?{}:{online_available:online})}],
  employee_services:[{employee_id:'40',branch_id:'10',service_id:'20',active:true}],
  services:[{recordID:'20',active:true,name:'Test service',base_price_minor:'9900',duration_minutes:'30'}],
  service_offers:[{service_id:'20',branch_id:'10',active:true,online_available:true}],
  booking_policies:[{recordID:'50',publication_state:'published',effective_from:'2020-01-01',sum_service_duration_default:true,slot_step_minutes:'15',booking_horizon_days:'365',minimum_notice_minutes:'0'}],
  work_intervals:[{employee_id:'40',branch_id:'10',kind:'work',starts_at:'2026-12-01T06:00:00.000Z',ends_at:'2026-12-01T18:00:00.000Z'}],
  clients:[{recordID:'60',network_id:'1',active:true,first_source_id:'30'}],
  client_contacts:[{client_id:'60',kind:'phone',normalized_value:'+79990000000',active:true}],
  channels:[{recordID:'30',active:true}],
  lifecycle_states:[{recordID:'70',entity_kind:'lead',is_initial:true,active:true},{recordID:'71',entity_kind:'visit',is_initial:true,active:true,occupies_slot:true}],
 };
 let id=100;const writes=[];
 const tx={networkId:'1',operationId:'90',
  async get(h,id){const row=rows[h]?.find(r=>r.recordID===id);assert.ok(row,`Unexpected get ${h}/${id}`);return structuredClone(row);},
  async list(h,{where={}}={}){return (rows[h]??[]).filter(r=>Object.entries(where).every(([k,v])=>String(r[k])===String(v))).map(r=>structuredClone(r));},
  async lock(){},async query(){return {rows:[],rowCount:0};},
  async create(h,values){const row={recordID:String(++id),network_id:'1',...values};(rows[h]??=[]).push(row);writes.push({h,values});return structuredClone(row);},
  async update(h,id,values){const row=rows[h]?.find(r=>r.recordID===id);assert.ok(row,`Unexpected update ${h}/${id}`);Object.assign(row,values);if(h==='employees')row.revision++;writes.push({h,values});return structuredClone(row);},
 };
 return {tx,rows,writes};
}
const clock=(t,now='2026-09-29T10:00:00Z')=>t.mock.timers.enable({apis:['Date'],now:new Date(now)});

test('offline specialist is hidden from public catalog and cannot be selected by forged employee id',async()=>{
 const f=fixture(false);const data=await catalog(f.tx,config);
 assert.deepEqual(data.employees,[]);assert.deepEqual(data.services,[]);
 await assert.rejects(()=>publicBooking(f.tx,{...actor,id:'2'},publicInput,{loadConfig:async()=>config}),{code:'SERVICE_NOT_ONLINE'});
 assert.deepEqual(f.writes,[]);
});

test('a stale public plan rechecks online assignment before accepting a slot or command',async()=>{
 const f=fixture(true);const plan=await planSelection(f.tx,config,publicInput);
 f.rows.employee_branches[0].online_available=false;
 assert.deepEqual(await slotCandidates(f.tx,plan,start),[]);
 const stale=fixture(true),list=stale.tx.list;let reads=0;
 stale.tx.list=async(h,options)=>{if(h==='employee_branches'&&++reads===2)stale.rows.employee_branches[0].online_available=false;return list(h,options);};
 await assert.rejects(()=>publicBooking(stale.tx,{...actor,id:'2'},publicInput,{loadConfig:async()=>config}),{code:'SLOT_TAKEN'});
 assert.equal(reads,2);assert.deepEqual(stale.writes,[]);
});

test('administrator creates a full reserved visit for offline specialist; widget origin rejects direct action',async t=>{
 clock(t);const admin=fixture(false);const result=await createVisit(admin.tx,actor,adminInput);
 assert.equal(result.visit.origin,'admin');assert.equal(admin.rows.visits.length,1);assert.equal(admin.rows.reservations.length,1);
 const forged=fixture(false);
 await assert.rejects(()=>createVisit(forged.tx,actor,{...adminInput,origin:'widget'}),{code:'EMPLOYEE_NOT_ONLINE'});
 assert.deepEqual(forged.writes,[]);
 await assert.rejects(()=>createVisitCore(forged.tx,actor,{...adminInput,origin:'widget'}),{code:'EMPLOYEE_NOT_ONLINE'});
 assert.deepEqual(forged.writes,[]);
});

test('staff can record a past single visit without queuing booking automation',async t=>{
 clock(t,'2026-12-01T11:00:00Z');
 const withAutomation=()=>{
  const f=fixture(true);
  f.rows.lifecycle_states[0].code='amo_booked';
  f.rows.business_operations=[{recordID:'90',accepted_at:new Date().toISOString()}];
  f.rows.message_templates=[{recordID:'80',network_id:'1',active:true,text:'Booking confirmed'}];
  f.rows.lifecycle_transitions=['lead_created','visit_changed'].map(event=>({
   entity_kind:'lead_automation',active:true,
   automation_config_json:{
    id:event,version:1,event,enabledAt:'2026-01-01T00:00:00.000Z',stageIds:['70'],delayMinutes:0,
    effects:[{code:'create_task',title:'Follow up',assignment:'unassigned',dueInMinutes:10}],
   },
  }));
  f.rows.lifecycle_transitions.push({
   entity_kind:'lead_automation',active:true,
   automation_config_json:{
    id:'booking-confirmation',sourceRuleId:'31830507',version:1,event:'stage_entered',
    enabledAt:'2026-01-01T00:00:00.000Z',stageIds:['70'],delayMinutes:0,
    effects:[{code:'send_message',channel:'telegram',templateId:'80',connectionId:'81'}],
   },
  });
  return f;
 };
 const administrator={...actor,allowedActions:['WF-04']};
 const future=withAutomation();
 const {confirmation}=await createVisit(future.tx,administrator,{...adminInput,startsAt:'2026-12-01T12:00:00.000Z'});
 assert.ok(confirmation.jobs.some(job=>job.payload_json.ruleId==='booking-confirmation'&&job.state==='pending'));
 assert.deepEqual(future.rows.scheduled_actions.map(job=>job.payload_json.ruleId).sort(),['booking-confirmation','lead_created','visit_changed']);

 for(const leadBranch of [null,'11']){
  const linked=withAutomation();
  linked.rows.leads=[{recordID:'75',network_id:'1',client_id:'60',branch_id:leadBranch,stage_id:'70',revision:1}];
  const {visit,confirmation}=await createVisit(linked.tx,administrator,{...adminInput,leadId:'75',expectedLeadRevision:1,startsAt:'2026-12-01T12:00:00.000Z'});
  assert.equal(visit.lead_id,'75');
  assert.equal(visit.branch_id,'10');
  assert.equal(linked.rows.leads[0].branch_id,leadBranch);
  assert.deepEqual(confirmation.jobs,[]);
  assert.ok(!linked.rows.scheduled_actions?.some(job=>job.payload_json.ruleId==='booking-confirmation'&&job.state==='pending'));
 }

 const past=withAutomation();
 const {visit}=await createVisit(past.tx,administrator,adminInput);
 assert.equal(visit.starts_at,start);
 assert.equal(past.rows.leads[0].recordID,visit.lead_id);
 assert.equal(past.rows.reservations[0].visit_id,visit.recordID);
 assert.equal(past.rows.scheduled_actions?.length??0,0);
});

test('past dates still obey work hours and stay forbidden for widget and series',async t=>{
 clock(t,'2026-12-01T11:00:00Z');
 const f=fixture(true);
 for(const origin of ['widget','integration','import']){
  await assert.rejects(()=>createVisitCore(f.tx,actor,{...adminInput,origin}),{code:'BOOKING_HORIZON'});
 }
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,seriesId:'80'}),{code:'BOOKING_HORIZON'});
 f.rows.work_intervals=[];
 await assert.rejects(()=>createVisit(f.tx,actor,adminInput),{code:'OUTSIDE_WORK_HOURS'});
 f.rows.booking_policies[0].minimum_notice_minutes='30';
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,startsAt:'2026-12-01T11:15:00.000Z'}),{code:'BOOKING_HORIZON'});
 f.rows.booking_policies[0].booking_horizon_days='34';
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,startsAt:'2027-02-01T10:00:00.000Z',seriesId:'80'}),{code:'BOOKING_HORIZON'});
 assert.deepEqual(f.writes,[]);
});

test('a single staff booking accepts 17:13 after day 34 while other creation paths keep their window',async t=>{
 clock(t,'2026-12-01T10:00:00Z');
 const f=fixture(true),startsAt='2027-02-01T14:13:00.000Z';
 f.rows.booking_policies[0].booking_horizon_days='34';
 f.rows.work_intervals.push({employee_id:'40',branch_id:'10',kind:'work',starts_at:'2027-02-01T06:00:00.000Z',ends_at:'2027-02-01T18:00:00.000Z'});
 for(const origin of ['widget','integration','import']){
  await assert.rejects(()=>createVisitCore(f.tx,actor,{...adminInput,origin,startsAt}),{code:'BOOKING_HORIZON'});
  await assert.rejects(()=>createVisitCore(f.tx,actor,{...adminInput,origin,startsAt:'2026-12-01T14:13:00.000Z'}),{code:'SLOT_STEP'});
 }
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,seriesId:'80',startsAt}),{code:'BOOKING_HORIZON'});
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,seriesId:'80',startsAt:'2026-12-01T14:13:00.000Z'}),{code:'SLOT_STEP'});
 for(const time of ['2027-02-01T14:13:01.000Z','2027-02-01T14:13:00.001Z']){
  await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,startsAt:time}),{code:'SLOT_STEP'});
 }
 await assert.rejects(()=>createVisit(f.tx,actor,{...adminInput,startsAt:'2027-02-01T19:13:00.000Z'}),{code:'OUTSIDE_WORK_HOURS'});
 assert.deepEqual(f.writes,[]);
 const {visit}=await createVisit(f.tx,actor,{...adminInput,startsAt});
 assert.equal(visit.starts_at,startsAt);
 assert.equal(visit.ends_at,'2027-02-01T14:43:00.000Z');
 assert.equal(visit.booking_policy_id,'50');
 assert.equal(f.rows.reservations[0].starts_at,startsAt);
});

test('public command core rechecks online status even after its slot candidate was accepted',async t=>{
 clock(t);const f=fixture(true),create=f.tx.create;
 f.tx.create=async(h,data)=>{const row=await create(h,data);if(h==='leads')f.rows.employee_branches[0].online_available=false;return row;};
 await assert.rejects(()=>publicBooking(f.tx,{...actor,id:'2'},publicInput,{loadConfig:async()=>config}),{code:'EMPLOYEE_NOT_ONLINE'});
 assert.equal(f.rows.visits,undefined);assert.equal(f.rows.reservations,undefined);
 // Client/lead writes are rolled back by the real surrounding command transaction.
});

test('legacy missing flag keeps previous online booking and explicit true still requires receives visits',async t=>{
 clock(t);
 for(const flag of [undefined,true]){
  const f=fixture(flag);assert.equal((await catalog(f.tx,config)).employees.length,1);
  const result=await publicBooking(f.tx,{...actor,id:'2'},publicInput,{loadConfig:async()=>config});
  assert.equal(result.visitId,f.rows.visits[0].recordID);assert.equal(f.rows.visits[0].origin,'widget');
 }
 const blocked=fixture(true);blocked.rows.employee_branches[0].can_receive_visits=false;
 assert.deepEqual((await catalog(blocked.tx,config)).employees,[]);
 await assert.rejects(()=>availability(blocked.tx,'10','40',[],start,end,{online:true}),{code:'EMPLOYEE_BRANCH_FORBIDDEN'});
});

test('dated online assignment is required for the visit civil date',async()=>{
 const f=fixture(false);
 f.rows.employee_branches.push({...f.rows.employee_branches[0],recordID:'42',online_available:true,valid_from:'2026-12-02'});
 assert.equal((await catalog(f.tx,config)).employees.length,1);
 const plan=await planSelection(f.tx,config,publicInput);assert.deepEqual(await slotCandidates(f.tx,plan,start),[]);
 await assert.rejects(()=>availability(f.tx,'10','40',[],start,end,{online:true}),{code:'EMPLOYEE_NOT_ONLINE'});
});

test('WF-29 preserves existing online flag or its absence, defaults new assignments offline and accepts explicit opt in',async()=>{
 for(const flag of [undefined,false,true]){
  const f=fixture(flag);
  await staffAccess(f.tx,actor,{employeeId:'40',expectedRevision:1,branches:[{branchId:'10',validFrom:'2020-01-01',canReceiveVisits:true}]},{});
  assert.equal(f.rows.employee_branches[0].online_available,flag);
  const assignmentWrite=f.writes.filter(x=>x.h==='employee_branches').at(-1);
  assert.equal(Object.hasOwn(assignmentWrite.values,'online_available'),false);
 }
 for(const explicit of [undefined,false,true]){
  const f=fixture(true);
  await staffAccess(f.tx,actor,{employeeId:'40',expectedRevision:1,branches:[{branchId:'10',validFrom:'2026-12-01',canReceiveVisits:true,...(explicit===undefined?{}:{onlineAvailable:explicit})}]},{});
  assert.equal(f.rows.employee_branches[0].active,false);
  assert.equal(f.rows.employee_branches[1].online_available,explicit??false);
 }
 const f=fixture(false);
 await staffAccess(f.tx,actor,{employeeId:'40',expectedRevision:1,branches:[{branchId:'10',validFrom:'2020-01-01',canReceiveVisits:true,onlineAvailable:true}]},{});
 assert.equal(f.rows.employee_branches[0].online_available,true);
 await assert.rejects(()=>staffAccess(f.tx,actor,{employeeId:'40',expectedRevision:2,branches:[{branchId:'10',validFrom:'2020-01-01',onlineAvailable:'false'}]},{}),{code:'INVALID_BOOLEAN'});
});

test('staff booking saves selected attendance and unsold goods in the visit transaction',async t=>{
 clock(t,'2026-12-01T11:00:00Z');
 for(const code of ['booked','arrived','no_show','confirmed']){
  const f=fixture(true);
  Object.assign(f.rows.lifecycle_states[1],{code:'booked'});
  f.rows.lifecycle_states.push({recordID:'72',entity_kind:'visit',code,active:true,counts_as_attended:code==='arrived'});
  f.rows.retail_items=[{recordID:'90',network_id:'1',name:'TEST крем',active:true,branch_ids:['10'],price_minor:'30000'}];
  const stateId=code==='booked'?'71':'72';
  const result=await createVisit(f.tx,{...actor,allowedActions:['WF-04','WF-06']},{...adminInput,initialStateId:stateId,retailItems:[{retailItemId:'90',quantity:'2',discountBps:'1000'}]});
  assert.equal(result.visit.state_id,stateId);
  assert.equal(result.visit.duration_minutes,'30');
  assert.equal(result.visit.payment_state,'unpaid');
  assert.equal(f.rows.reservations?.length??0,code==='no_show'?0:1);
  assert.deepEqual(result.items.filter(item=>item.retail_item_id).map(item=>[item.retail_item_id,item.quantity,item.final_amount_minor]),[['90','2','54000']]);
  assert.ok(!f.writes.some(({h})=>['sales','receivables','money_movements','service_deliveries'].includes(h)));
 }
});

test('staff booking requires status permission and rejects goods from another branch',async t=>{
 clock(t,'2026-12-01T11:00:00Z');
 const f=fixture(true);
 Object.assign(f.rows.lifecycle_states[1],{code:'booked'});
 const staff={...actor,superuser:false,allowedActions:['WF-04']};
 await assert.rejects(createVisit(f.tx,staff,{...adminInput,initialStateId:'71'}),{code:'ROLE_FORBIDDEN'});
 f.rows.retail_items=[{recordID:'90',network_id:'1',active:true,branch_ids:['11'],price_minor:'30000'}];
 await assert.rejects(createVisit(f.tx,actor,{...adminInput,retailItems:[{retailItemId:'90'}]}),{code:'ITEM_UNAVAILABLE'});
 assert.deepEqual(f.writes,[]);
});
