import test from 'node:test';
import assert from 'node:assert/strict';
import {validateSourcePaidServiceEvidence as validate} from '../../modules/domain/payroll/payroll-source-paid-proof.mjs';

const packet = () => ({timezone:'Europe/Moscow',
  record:{resource:'record',data:{id:11,company_id:22,visit_id:33,staff_id:44,datetime:'2026-01-05T10:00:00+03:00',attendance:1,visit_attendance:1,paid_full:1,deleted:false,services:[{id:55,amount:1,cost_per_unit:'100.01',discount:'0',cost_to_pay:'100.01'}],documents:[{id:66,number:'DOC-1',type_id:1,company_id:22,record_id:11,visit_id:33}]}},
  operation:{resource:'finances_operation',data:{id:77,record_id:11,visit_id:33,document_id:66,sold_item_id:55,sold_item_type:'service',amount:'100.01',date:'2026-01-05T11:00:00+03:00',account:{id:88},expense:{title:'Оплата услуги'},record:{id:11,location_id:22,staff_id:44,visit_id:33,date:'2026-01-05T10:00:00+03:00',deleted:false}}},
  history:{checkedAsOf:'2026-01-06T12:00:00Z',document_number:'DOC-1',queries:[
    {deleted:0,document_number:'DOC-1',start_date:'2026-01-01',end_date:'2026-01-06',total:1,rows:[{record_id:11,visit_id:33,operation_id:77,document_id:66,row_hash:'a'.repeat(64)}]},
    {deleted:1,document_number:'DOC-1',start_date:'2026-01-01',end_date:'2026-01-06',total:0,rows:[]},
  ]}});
const invalid = value => assert.throws(()=>validate(value),{code:'SOURCE_PAID_SERVICE_EVIDENCE_INVALID'});

test('one service with linked payment and attested history yields exact identifiers and final money',()=>{
  assert.deepEqual(validate(packet()),{sourceTenant:'22',sourceRecordId:'11',sourceVisitId:'33',sourceServiceId:'55',sourceEmployeeId:'44',workDate:'2026-01-05',quantity:'1',grossMinor:'10001',discountMinor:'0',discountBps:'0',finalMinor:'10001',operationId:'77',documentId:'66',checkedAsOf:'2026-01-06T12:00:00Z'});
});
test('rejects mismatched event, visit, service, document, employee and company links',()=>{
  for (const change of [
    p=>{p.record.resource='finances_operation';}, p=>{p.operation.resource='record';},
    p=>{p.operation.data.record_id=12;},p=>{p.operation.data.visit_id=34;},p=>{p.operation.data.document_id=67;},
    p=>{p.operation.data.sold_item_id=56;},p=>{p.operation.data.sold_item_type='goods';},
    p=>{p.record.data.documents[0].company_id=23;},p=>{p.record.data.documents[0].record_id=12;},p=>{p.record.data.documents[0].visit_id=34;},
    p=>{p.operation.data.record.staff_id=45;},p=>{p.operation.data.record.location_id=23;},
    p=>{p.history.queries[0].rows[0].operation_id=78;},p=>{p.history.queries[0].rows[0].document_id=67;},
  ]) {const p=packet();change(p);invalid(p);}
});
test('rejects ambiguous items, nonattendance, cancelled operations and malformed history',()=>{
  for (const change of [
    p=>{p.record.data.services.push({...p.record.data.services[0]});},p=>{p.record.data.documents.push({...p.record.data.documents[0]});},
    p=>{p.record.data.services[0].amount=2;},p=>{p.record.data.paid_full=0;},p=>{p.record.data.attendance=0;},p=>{p.record.data.visit_attendance=0;},
    p=>{p.record.data.deleted=true;},p=>{p.operation.data.record.deleted=true;},
    p=>{p.history.queries[1].total=1;p.history.queries[1].rows=[{operation_id:77}];},
    p=>{p.history.queries[0].rows.push({...p.history.queries[0].rows[0]});p.history.queries[0].total=2;},
    p=>{p.history.queries[0].total=2;},p=>{p.history.queries[1].deleted=0;},p=>{p.history.queries[0].rows[0].row_hash='bad';},
  ]) {const p=packet();change(p);invalid(p);}
});
test('uses exact decimal strings and refuses negative, zero, rounding and mismatched amounts',()=>{
  for (const value of ['0','-1','1.001','1e2',' 100.01','100,01',100.01]) {const p=packet();p.operation.data.amount=value;invalid(p);}
  const p=packet();p.operation.data.amount='100.02';invalid(p);
});
test('rejects missing fields and incomplete or inconsistent history dates',()=>{
  for(const change of [
    p=>{p.operation.data.account.id=null;},p=>{p.operation.data.expense.title='';},p=>{p.record.data.documents[0].number='';},
    p=>{p.history.document_number='';},p=>{p.history.queries[0].document_number='other';},
    p=>{p.history.queries[0].start_date='2026-01-06';},p=>{p.history.queries[1].end_date='2026-01-05';},
    p=>{p.history.checkedAsOf='2026-01-05T00:00:00Z';},p=>{p.history.checkedAsOf='9999-01-01T00:00:00Z';},
    p=>{p.record.data.datetime='2026-02-30T10:00:00Z';},p=>{p.timezone='Invalid/Zone';},
    p=>{p.operation.data.date='2026-01-06T10:00:00Z';},
  ]) {const p=packet();change(p);invalid(p);}
});

test('validates original price, exact percentage discount and rounded paid final',()=>{
 const p=packet();Object.assign(p.record.data.services[0],{cost_per_unit:'125.00',discount:'20',cost_to_pay:'100.00'});p.operation.data.amount='100.00';
 const result=validate(p);assert.equal(result.grossMinor,'12500');assert.equal(result.discountMinor,'2500');assert.equal(result.discountBps,'2000');assert.equal(result.finalMinor,'10000');
 p.record.data.services[0].discount='19';invalid(p);
});

test('original integer document and rubles, compact offset and branch-local wall time remain unchanged',()=>{
 const p=packet();p.record.data.documents[0].number=123456;p.history.document_number='123456';for(const q of p.history.queries)q.document_number='123456';p.record.data.services[0].cost_per_unit=100;p.record.data.services[0].cost_to_pay=100;p.operation.data.amount=100;p.operation.data.date='2026-01-05T11:00:00+0300';p.operation.data.record.date='2026-01-05 10:00:00';const original=structuredClone(p);assert.equal(validate(p).finalMinor,'10000');assert.deepEqual(p,original);
 p.operation.data.record.date='2026-02-30 10:00:00';invalid(p);
});
