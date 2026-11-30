import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './source-facts-fixture.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';

test('existing WF-27 source facts are importable and idempotent, but do not prove paid visit accruals',async()=>{
 const f=fixture(), preview=await f.preview();assert.equal(preview.ready,true);
 const imported=await f.apply(preview.previewHash);assert.equal(imported.inserted,2);assert.equal(imported.status,'verified');
 const repeated=await f.apply();assert.equal(repeated.inserted,0);assert.equal(f.writes.length,2);
 assert.deepEqual([...new Set(f.writes.map(write=>write.handle))].sort(),['payroll_source_facts','payroll_source_snapshots']);
 // The old fact has attended/amount and content hashes but no visit/payment/refund linkage.
 assert.equal(f.packet.facts[0].sourceJson.attended,true);
 assert.equal(f.packet.facts[0].sourceJson.paymentId,undefined);
 const list=f.tx.list.bind(f.tx);f.tx.list=async(handle,options)=>f.data[handle]?list(handle,options):[];delete f.tx.query;
 const actor={...f.actor,superuser:true};
 for(const [dateFrom,dateTo,view] of [['2026-10-01','2026-10-01','day'],['2026-10-01','2026-10-03','settlements']]){
  const response=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'2',employeeId:'7',dateFrom,dateTo,view});
  assert.deepEqual(response.rows,[]);assert.equal(response.totals,null);assert.ok(response.issues.some(issue=>issue.code==='PAYROLL_SOURCE_OVERLAP'));
 }
});
test('self-asserted paid flag and refund-free claim in an old source fact never become payment proof',async()=>{
 const f=fixture();Object.assign(f.packet.facts[0].sourceJson,{paymentId:'synthetic-payment',paid:true,refundHistoryComplete:true});f.refresh();
 const applied=await f.apply();assert.equal(applied.status,'verified');
 const list=f.tx.list.bind(f.tx);f.tx.list=async(handle,options)=>f.data[handle]?list(handle,options):[];delete f.tx.query;
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'2',employeeId:'7',dateFrom:'2026-10-01',dateTo:'2026-10-01',view:'day'});
 assert.equal(result.totals,null);assert.deepEqual(result.rows,[]);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_SOURCE_OVERLAP'));
});
