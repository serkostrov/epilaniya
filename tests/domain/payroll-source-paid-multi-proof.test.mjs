import test from 'node:test';
import assert from 'node:assert/strict';
import {validateSourcePaidMultiServiceEvidence as validate} from '../../modules/domain/payroll/payroll-source-paid-multi-proof.mjs';

const packet = (count=2) => {
  const services = Array.from({length:count},(_,i)=>({id:55+i,amount:1,cost_per_unit:'125.00',discount:'20',cost_to_pay:'100.00'}));
  const operations = services.map((service,i)=>({resource:'finances_operation',data:{id:77+i,record_id:11,visit_id:33,document_id:66,sold_item_id:service.id,sold_item_type:'service',amount:'100.00',date:'2026-01-05T11:00:00+03:00',account:{id:88},expense:{title:'Оплата услуги'},record:{id:11,location_id:22,staff_id:44,visit_id:33,date:'2026-01-05T10:00:00+03:00',deleted:false}}}));
  return {timezone:'Europe/Moscow',record:{resource:'record',data:{id:11,company_id:22,visit_id:33,staff_id:44,datetime:'2026-01-05T10:00:00+03:00',attendance:1,visit_attendance:1,paid_full:1,deleted:false,services,documents:[{id:66,number:'DOC-1',type_id:7,company_id:22,record_id:11,visit_id:33}]}},operations,
    history:{documentHistoryComplete:true,totalMinor:String(count*10000),checkedAsOf:'2026-01-06T12:00:00Z',document_number:'DOC-1',queries:[
      {deleted:0,document_number:'DOC-1',start_date:'2022-01-01',end_date:'2026-01-06',total:count,rows:operations.map(op=>({record_id:11,visit_id:33,operation_id:op.data.id,document_id:66,amountMinor:'10000',row_hash:'a'.repeat(64)}))},
      {deleted:1,document_number:'DOC-1',start_date:'2022-01-01',end_date:'2026-01-06',total:0,rows:[]}]}};
};
const invalid = p => assert.throws(()=>validate(p),{code:'SOURCE_PAID_SERVICE_EVIDENCE_INVALID'});
test('two or three services produce independent exact proofs without changing input',()=>{
  for(const count of [2,3]) {const p=packet(count), original=structuredClone(p), result=validate(p);assert.deepEqual(p,original);assert.equal(result.services.length,count);assert.deepEqual(result.services.map(x=>x.finalMinor),Array(count).fill('10000'));assert.equal(result.documentId,'66');assert.equal(result.workDate,'2026-01-05');}
});
test('allows one linked stock document while payments target the cash document',()=>{
  const p=packet();p.record.data.documents.push({id:67,type_id:8,type_title:'Списание расходников',company_id:22,record_id:11,visit_id:null});assert.equal(validate(p).services.length,2);
  p.operations[0].data.document_id=67;invalid(p);
});
test('rejects missing, repeated or extra service, operation and history rows',()=>{
  for(const change of [
    p=>p.operations.pop(),p=>{p.operations[0].status='delete';},p=>{p.operations[0].data.deleted=true;}, p=>{p.record.data.services[1].id=55;}, p=>{p.operations[1].data.id=77;},
    p=>{p.operations[1].data.sold_item_id=55;},p=>{p.operations[1].data.sold_item_id=99;},
    p=>{p.history.queries[0].rows[1].operation_id=77;},p=>{p.history.queries[0].rows.pop();},
    p=>{p.history.queries[1].rows.push({operation_id:77});p.history.queries[1].total=1;},
    p=>{p.history.queries[0].total=1;},p=>{p.history.queries[1].deleted=0;},
  ]) {const p=packet();change(p);invalid(p);}
});
test('rejects inconsistent prices, dates, links and history',()=>{
  for(const change of [
    p=>{p.history.documentHistoryComplete=false;},p=>{p.history.queries[0].start_date='2023-01-01';},p=>{p.history.queries[1].start_date='2021-01-01';},p=>{p.history.totalMinor='19999';},p=>{p.history.totalMinor=20000;},p=>{p.history.queries[0].rows[1].amountMinor='9999';},
    p=>{p.history.queries[0].rows[0].amountMinor='9999';p.history.queries[0].rows[1].amountMinor='10001';},
    p=>{p.operations[1].data.amount='99.99';},p=>{p.record.data.services[1].cost_to_pay='99.99';},
    p=>{p.operations[1].data.amount='100.001';},p=>{p.operations[1].data.record.staff_id=45;},
    p=>{p.operations[1].data.date='2026-01-06T11:00:00+03:00';},p=>{p.history.checkedAsOf='2026-01-05T00:00:00Z';},
    p=>{p.history.queries[0].end_date='2026-01-05';},p=>{p.history.queries[0].rows[1].row_hash='bad';},
  ]) {const p=packet();change(p);invalid(p);}
});
test('rejects unexpected or mismatched documents and service count',()=>{
  for(const change of [
    p=>{p.record.data.documents[0].type_id=1;},p=>{p.record.data.documents.push({...p.record.data.documents[0],id:67});},
    p=>{p.record.data.documents.push({id:67,type_id:8,type_title:'wrong',company_id:22,record_id:11});},
    p=>{p.record.data.documents.push({id:67,type_id:8,type_title:'Списание расходников',company_id:22,record_id:11,visit_id:34});},
    p=>{p.record.data.services.length=1;},p=>{p.record.data.services=Array(101).fill(p.record.data.services[0]);},
    p=>{p.record.data.documents.push({id:67,type_id:8,type_title:'Списание расходников',company_id:23,record_id:11});},
  ]) {const p=packet();change(p);invalid(p);}
});
