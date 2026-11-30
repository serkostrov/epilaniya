import test from 'node:test';
import assert from 'node:assert/strict';
import {planSourceVisit,sourceLocalToInstant,sourceRublesToMinor,SOURCE_VISIT_STATES} from '../../modules/domain/imports/source-visit-plan.mjs';

const source=()=>({recordID:'20',branch_id:'10',source_key:'a'.repeat(64),source_file_sha256:'b'.repeat(64),content_hash:'c'.repeat(64),starts_at_local:'2026-10-01T12:30:00',status:'Ожидание клиента',client_name:'Анна',employee_name:'Мария',source_visit_json:{comment:'Комментарий',paid_fully_label:'Оплачен'},services_json:[{service_name:'Процедура',base_price_rub:'1 200,00',final_price_rub:1000}]});
const state=(code='booked')=>({recordID:'30',code,active:true,entity_kind:'visit',counts_as_attended:code==='arrived',occupies_slot:['booked','confirmed'].includes(code)});
const code=value=>error=>error.code===value;

test('source amounts preserve exact kopecks and unknown amounts',()=>{
 assert.equal(sourceRublesToMinor('12 345,67'),'1234567');
 assert.equal(sourceRublesToMinor(0),'0');
 assert.equal(sourceRublesToMinor(null),null);
 assert.equal(sourceRublesToMinor(''),null);
 for(const value of [-1,'12.001','NaN','1e3',Infinity,'90071992547410'])assert.throws(()=>sourceRublesToMinor(value),code('SOURCE_AMOUNT_INVALID'));
});

test('source local time resolves only one actual instant in a supplied timezone',()=>{
 assert.equal(sourceLocalToInstant('2026-10-01 12:30:00','Europe/Moscow'),'2026-10-01T09:30:00.000Z');
 assert.equal(sourceLocalToInstant('2026-10-01T12:30:00','Asia/Kathmandu'),'2026-10-01T06:45:00.000Z');
 assert.throws(()=>sourceLocalToInstant('2026-02-30T12:30:00','Europe/Moscow'),code('SOURCE_TIME_INVALID'));
 assert.throws(()=>sourceLocalToInstant('2026-10-01T12:30:00'),code('SOURCE_TIMEZONE_REQUIRED'));
 assert.throws(()=>sourceLocalToInstant('2026-03-29T02:30:00','Europe/Berlin'),code('SOURCE_TIME_AMBIGUOUS'));
 assert.throws(()=>sourceLocalToInstant('2026-10-25T02:30:00','Europe/Berlin'),code('SOURCE_TIME_AMBIGUOUS'));
});

test('visit plan contains known facts without fabricated identity, duration, payments or quantities',()=>{
 const input=source(),before=structuredClone(input);
 const plan=planSourceVisit(input,{timeZone:'Europe/Moscow',state:state()});
 assert.equal(plan.visit.starts_at,'2026-10-01T09:30:00.000Z');
 for(const field of ['client_id','employee_id','ends_at','duration_minutes','sum_durations','booking_policy_id','request_purpose','payment_state'])assert.equal(plan.visit[field],null,field);
 assert.equal(plan.visit.client_name_snapshot,'Анна');
 assert.equal(plan.visit.employee_name_snapshot,'Мария');
 assert.equal(plan.items[0].base_unit_price_minor,'120000');
 assert.equal(plan.items[0].final_amount_minor,'100000');
 assert.equal(plan.items[0].service_id,null);
 for(const field of ['quantity','discount_bps','duration_minutes'])assert.equal(plan.items[0][field],null);
 assert.equal(plan.knownFinalAmountMinor,'100000');
 assert.equal(plan.unknownAmountCount,0);
 assert.deepEqual(input,before);
 assert.equal(plan.deliveries,undefined);
 assert.equal(plan.payments,undefined);
});

test('confirmed links and same-size operator corrections are retained',()=>{
 const input=source();
 input.operator_correction_json={startsAtLocal:'2026-10-02T13:00:00',clientName:'Анна Иванова',employeeName:'Мария Петрова',serviceNames:['Массаж'],note:''};
 const plan=planSourceVisit(input,{timeZone:'Europe/Moscow',state:state(),clientId:'40',employeeId:'50',serviceIds:new Map([['массаж','60']])});
 assert.equal(plan.visit.client_id,'40');assert.equal(plan.visit.employee_id,'50');
 assert.equal(plan.visit.starts_at,'2026-10-02T10:00:00.000Z');
 assert.equal(plan.visit.note,'');assert.equal(plan.items[0].name_snapshot,'Массаж');assert.equal(plan.items[0].service_id,'60');
 input.operator_correction_json.serviceNames=['Массаж','Другая услуга'];
 assert.throws(()=>planSourceVisit(input,{timeZone:'Europe/Moscow',state:state()}),code('SOURCE_VISIT_ITEMS_REVIEW_REQUIRED'));
});

test('all source statuses keep attendance separate from service-delivery facts',()=>{
 for(const [label,value]of Object.entries(SOURCE_VISIT_STATES)){
  const input={...source(),status:label};
  assert.equal(planSourceVisit(input,{timeZone:'Europe/Moscow',state:state(value)}).visit.state_id,'30');
 }
 assert.throws(()=>planSourceVisit({...source(),status:'Клиент пришёл'},{timeZone:'Europe/Moscow',state:state('completed')}),code('SOURCE_VISIT_STATE_UNMAPPED'));
 assert.throws(()=>planSourceVisit(source(),{timeZone:'Europe/Moscow',state:{...state(),occupies_slot:false}}),code('SOURCE_VISIT_STATE_UNMAPPED'));
});

test('no service rows and no amount do not synthesize a price or a service',()=>{
 assert.deepEqual(planSourceVisit({...source(),services_json:[]},{timeZone:'Europe/Moscow',state:state()}).items,[]);
 const input=source();delete input.services_json[0].final_price_rub;
 const plan=planSourceVisit(input,{timeZone:'Europe/Moscow',state:state()});
 assert.equal(plan.items[0].final_amount_minor,null);assert.equal(plan.unknownAmountCount,1);
});
