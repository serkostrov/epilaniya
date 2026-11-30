import test from 'node:test';
import assert from 'node:assert/strict';
import {validateSourcePackageEvidence as validate} from '../../modules/domain/payroll/payroll-source-package-proof.mjs';
import {fixture} from './payroll-source-package-fixture.mjs';
test('proof binds a prepaid purchase, a single consumption and a revaluation without new cash',()=>{const p=fixture(),before=structuredClone(p),proof=validate(p);assert.equal(proof.retailGrossMinor,'10000');assert.equal(proof.packageMinor,'6000');assert.equal(proof.packageRevaluationMinor,'4000');assert.deepEqual(p,before);});
test('missing payment, inconsistent product, time, history or valuation is rejected',()=>{
 for(const change of [p=>p.serviceRecord.data.services[0].cost_to_pay=1,p=>p.observation.use.sourceInstanceId=91,p=>p.observation.use.linkedVisit.record=11,p=>p.observation.costRecalculation.amountMinor='6000',p=>p.observation.costRecalculation.postedAt='2026-11-05T11:00:00+0300',p=>p.observation.package.sourceSaleTime='2026-11-05T10:00:00+0300',p=>p.purchaseRecord.data.goods_transactions[0].cost_to_pay=301,p=>p.purchaseOperation.data.amount=0,p=>p.observation.reversalObservation.cashJournalScope.noServiceReceipt=false,p=>p.observation.reversalObservation.purchaseTransactionVersions.events.push({status:'delete',operationId:93}),p=>p.observation.reversalObservation.productCardNoAdditionalLinkedEvents=false,p=>p.observation.package.card.sha256='bad']){const p=fixture();change(p);assert.throws(()=>validate(p),{code:'SOURCE_PACKAGE_EVIDENCE_INVALID'});}
});
test('warehouse document and an earlier same-day use preserve the service day',()=>{
 const p=fixture();p.purchaseRecord.data.documents.push({id:98,type_id:8,type_title:'Списание расходников',company_id:20,record_id:11,visit_id:31});p.observation.use.postedAt=p.observation.costRecalculation.postedAt='2026-11-05T09:00:00+0300';assert.equal(validate(p).workDate,'2026-11-05');
 p.purchaseRecord.data.documents[1].type_title='Другой документ';assert.throws(()=>validate(p),{code:'SOURCE_PACKAGE_EVIDENCE_INVALID'});p.purchaseRecord.data.documents.pop();p.observation.use.postedAt=p.observation.costRecalculation.postedAt='2026-11-04T09:00:00+0300';assert.throws(()=>validate(p),{code:'SOURCE_PACKAGE_EVIDENCE_INVALID'});
});

test('stock document may omit visit group but a cash document or conflicting stock group may not',()=>{
 for(const value of [undefined,null,0,'0',31]){const p=fixture();p.purchaseRecord.data.documents.push({id:98,type_id:8,type_title:'Списание расходников',company_id:20,record_id:11,...(value===undefined?{}:{visit_id:value})});assert.equal(validate(p).workDate,'2026-11-05');}
 for(const mutate of [p=>{p.purchaseRecord.data.documents[0].visit_id=0;},p=>{p.purchaseRecord.data.documents.push({id:98,type_id:8,type_title:'Списание расходников',company_id:20,record_id:11,visit_id:32});},p=>{p.purchaseRecord.data.documents.push({id:98,type_id:8,type_title:'Списание расходников',company_id:21,record_id:11});},p=>{p.purchaseRecord.data.documents.push({id:98,type_id:8,type_title:'Списание расходников',company_id:20,record_id:12});}]){const p=fixture();mutate(p);assert.throws(()=>validate(p),{code:'SOURCE_PACKAGE_EVIDENCE_INVALID'});}
});
