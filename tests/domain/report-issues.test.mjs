import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Database} from '../../modules/domain/store.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {readReportIssues} from '../../modules/domain/reporting/report-issues.mjs';
import {ensureReportStorage} from '../../modules/domain/reporting/report-storage.mjs';

test('report issue pages preserve numeric cursor order, legacy runs and network/branch authorization',{skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
 const f=JSON.parse(fs.readFileSync('.runtime/test-fixture.json')),db=new Database(),rollback=new Error('report issues rollback');
 try{await assert.rejects(db.transaction(async tx=>{
  await ensureReportStorage(tx);
  const at=new Date().toISOString(),issues=['9','10','11'].map(id=>({code:'SALE_ITEMS_TOTAL_MISMATCH',entity:'sales',id,expected:'100',actual:'99'}));
  const base={kind:'policy_preview',state:'succeeded',period_from:'2026-09-01',period_to:'2026-09-30',scope_json:{purpose:'reconciliation',branchIds:[f.branchA]},policy_versions_json:{},source_watermark:'test',started_at:at,finished_at:at};
  const run=await tx.create('calculation_runs',{...base,result_summary_json:{issue_storage:'epilaniya_report_trace',issueCount:issues.length}});
  for(const issue of issues)await tx.query("INSERT INTO epilaniya_report_trace(network_id,run_id,policy_id,source_entity,source_record_id,payload) VALUES($1,$2,0,'reconciliation/SALE_ITEMS_TOTAL_MISMATCH/sales',$3,$4::jsonb)",[f.networkId,run.recordID,issue.id,JSON.stringify(issue)]);
  const actor={id:f.adminId,networkId:f.networkId,superuser:false,branches:[f.branchA],access:{...emptyAccess(),readableModules:['calculation_runs']}};
  const first=await readReportIssues(tx,actor,run.recordID,new URLSearchParams({limit:'2'}));assert.deepEqual(first.records.map(r=>r.id),['9','10']);assert.equal(first.total,3);assert.ok(first.nextCursor);
  const second=await readReportIssues(tx,actor,run.recordID,new URLSearchParams({limit:'2',cursor:first.nextCursor}));assert.deepEqual(second.records.map(r=>r.id),['11']);assert.equal(second.nextCursor,null);
  for(const denied of [{...actor,branches:[f.branchB]},{...actor,networkId:'1'}])await assert.rejects(()=>readReportIssues(tx,denied,run.recordID,new URLSearchParams()),{code:'NOT_FOUND'});
  await assert.rejects(()=>readReportIssues(tx,actor,run.recordID,new URLSearchParams('limit=0')),{code:'INVALID_PAGINATION'});
  await assert.rejects(()=>readReportIssues(tx,actor,run.recordID,new URLSearchParams('cursor=broken!')),{code:'INVALID_CURSOR'});
  const legacy=await tx.create('calculation_runs',{...base,result_summary_json:{issues}});
  const oldFirst=await readReportIssues(tx,actor,legacy.recordID,new URLSearchParams({limit:'2'}));const oldNext=await readReportIssues(tx,actor,legacy.recordID,new URLSearchParams({limit:'2',cursor:oldFirst.nextCursor}));assert.deepEqual([...oldFirst.records,...oldNext.records],issues);
  throw rollback;
 },{actorId:f.adminId,networkId:f.networkId}),error=>error===rollback);}finally{await db.close();}
});
