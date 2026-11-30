import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,row} from './source-facts-fixture.mjs';
import {createPayrollFactsImporter,PAYROLL_PAID_FACTS_FORMAT} from '../../modules/domain/payroll/payroll-source-facts.mjs';
import {payrollPreviewFactsHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';

function setup() {
  const f=fixture(),p=f.packet;
  p.format=PAYROLL_PAID_FACTS_FORMAT;p.periodFrom=p.periodTo='2026-10-01';
  f.data.motivation_schemes[0].effective_from='2026-09-01T00:00:00Z';
  f.data.motivation_schemes[0].source_scheme_json.capturedAt='2026-09-01T00:00:00Z';
  f.data.payroll_rules[0].effective_from='2026-09-01T00:00:00Z';
  f.data.services=[row('70',{name:'Synthetic service'})];
  f.data.external_ids.push(row('71',{source_system:'yclients',source_tenant:'200',entity_kind:'services',external_id:'700',target_module:'services',target_record_id:'70'}));
  const fact=p.facts[0];fact.sourceKey='yclients:200:101:service:700';fact.amountMinor='9000';fact.quantity='1';fact.workDate='2026-10-01';
  Object.assign(fact.sourceJson,{sourceKey:fact.sourceKey,workDate:fact.workDate,sourceItemId:'700',grossMinor:'10000',discountMinor:'1000',quantity:'1',paidEvidenceFiles:{recordFileId:'92',operationFileId:'93',historyFileId:'94'}});
  const evidence={record:{resource:'record',data:{id:101,company_id:200,visit_id:102,staff_id:600,datetime:'2026-10-01T10:00:00+03:00',attendance:1,visit_attendance:1,paid_full:1,deleted:false,services:[{id:700,amount:1,cost_per_unit:'100.00',discount:'10',cost_to_pay:'90.00'}],documents:[{id:103,number:'SYN-1',type_id:1,company_id:200,record_id:101,visit_id:102}]}},
    operation:{resource:'finances_operation',data:{id:104,record_id:101,visit_id:102,document_id:103,sold_item_id:700,sold_item_type:'service',amount:'90.00',date:'2026-10-01T11:00:00+03:00',account:{id:105},expense:{title:'Synthetic'},record:{id:101,location_id:200,staff_id:600,visit_id:102,date:'2026-10-01T10:00:00+03:00',deleted:false}}},
    history:{checkedAsOf:'2026-10-03T12:00:00Z',document_number:'SYN-1',queries:[{deleted:0,document_number:'SYN-1',start_date:'2026-10-01',end_date:'2026-10-03',total:1,rows:[{record_id:101,visit_id:102,operation_id:104,document_id:103,row_hash:'a'.repeat(64)}]},{deleted:1,document_number:'SYN-1',start_date:'2026-10-01',end_date:'2026-10-03',total:0,rows:[]}]}};
  f.request.sourceFileIds.push('92','93','94');
  const refresh=()=>{f.refresh();Object.assign(f.request.checksums,{'92':p.sourceHash,'93':'b'.repeat(64),'94':'c'.repeat(64)});};
  const deps={...f.dependencies,readPaidEvidenceFiles:async()=>structuredClone(evidence)};
  const importer=createPayrollFactsImporter(deps);
  refresh();return {...f,evidence,deps,refresh,importer};
}

test('paid evidence imports once, stays incomplete and repeats without writes',async()=>{
  const f=setup();const preview=await f.importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true);
  const applied=await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
  assert.equal(applied.inserted,2);assert.equal(applied.snapshot.source_format,PAYROLL_PAID_FACTS_FORMAT);
  assert.equal(applied.snapshot.coverage_json.complete,false);assert.equal(applied.snapshot.coverage_json.paidReady,false);
  assert.equal(applied.snapshot.coverage_json.paidServiceProof.finalMinor,'9000');assert.equal(applied.snapshot.coverage_json.paidServiceProof.grossMinor,'10000');
  const again=await f.importer(f.tx,f.actor,f.request);assert.equal(again.ready,true);assert.equal(again.skipped,2);
});
test('paid import preserves a full undiscounted price exactly',async()=>{
  const f=setup();f.evidence.record.data.services[0].discount='0';f.evidence.record.data.services[0].cost_to_pay='100.00';f.evidence.operation.data.amount='100.00';
  f.packet.facts[0].amountMinor='10000';f.packet.facts[0].sourceJson.discountMinor='0';f.refresh();
  const result=await f.importer(f.tx,f.actor,f.request);assert.equal(result.ready,true);
  const saved=await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:result.previewHash});
  assert.equal(saved.snapshot.coverage_json.paidServiceProof.grossMinor,'10000');assert.equal(saved.snapshot.coverage_json.paidServiceProof.finalMinor,'10000');
});
test('forged source proof, wrong amounts, missing files and stale rule fail closed',async()=>{
  for(const mutate of [
    f=>{f.packet.coverage.paidServiceProof={};},f=>{f.packet.facts[0].sourceJson.grossMinor='9000';},
    f=>{f.packet.facts[0].amountMinor='9001';},f=>{f.request.sourceFileIds.pop();},
    f=>{f.data.payroll_rules[0].effective_from='2026-10-01T12:00:00Z';},
    f=>{f.evidence.operation.data.amount='89.99';},
  ]) {const f=setup();mutate(f);f.refresh();await assert.rejects(f.importer(f.tx,f.actor,f.request));assert.equal(f.writes.length,0);}
});
test('legacy packets cannot claim server payment proof',async()=>{
  const f=setup();f.packet.format='epilaniya.yclients-payroll-facts.v1';f.packet.coverage.paidServiceProof={};f.refresh();
  await assert.rejects(f.importer(f.tx,f.actor,f.request),{code:'PAYROLL_PAID_PROOF_FORBIDDEN'});
});
test('same-day distinct paid facts coexist, duplicates and primary source block',async()=>{
  for(const mode of ['distinct','record','operation','primary','totals','totals_with_facts']) {
    const f=setup(),old=row('500',{branch_id:'2',source_tenant:'200',timezone:'Europe/Moscow',source_hash:'f'.repeat(64),period_from:'2026-10-01',period_to:'2026-10-01',status:'source',source_format:PAYROLL_PAID_FACTS_FORMAT,
      coverage_json:{complete:false,verified:false,paidServiceProof:{sourceTenant:'200',sourceRecordId:mode==='record'?'101':'201',sourceServiceId:'700',operationId:mode==='operation'?'104':'204'}}});
    if(mode==='primary') {old.source_format='epilaniya.yclients-payroll-facts.v1';old.coverage_json={};}
    if(mode.startsWith('totals')) {old.source_format='epilaniya.yclients-payroll-facts.v1';old.coverage_json={complete:false,verified:false,sourceReportedTotalsOnly:true,factsHash:payrollPreviewFactsHash([])};}
    f.data.payroll_source_snapshots.push(old);
    if(!mode.startsWith('totals') && mode!=='primary') f.data.payroll_source_facts.push(row('501',{snapshot_id:'500',source_key:`yclients:200:${old.coverage_json.paidServiceProof.sourceRecordId}:service:700`}));
    if(mode==='totals_with_facts')f.data.payroll_source_facts.push(row('501',{snapshot_id:'500',source_key:'other'}));
    const result=await f.importer(f.tx,f.actor,f.request);
    assert.equal(result.ready,['distinct','totals'].includes(mode),mode);
  }
});
test('paid source requires exactly one matching employee control',async()=>{
 const f=setup();f.packet.coverage.employeeControls=[];f.refresh();await assert.rejects(f.importer(f.tx,f.actor,f.request),{code:'PAYROLL_PAID_FACT_MISMATCH'});assert.equal(f.writes.length,0);
});
