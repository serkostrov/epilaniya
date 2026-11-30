import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions,ROOT} from '../../modules/domain/config.mjs';
import {Database,Transaction,decode,encode} from '../../modules/domain/store.mjs';
import {authorizeCommand,authorizeEdit,authorizeReplay} from '../../modules/domain/access/auth.mjs';
import {testAccess} from './access-fixture.mjs';
import {supplementAmocrmLeadBudgets} from '../../modules/domain/crm/amocrm-lead-budget.mjs';
import path from 'node:path';

const sha='a'.repeat(64),rowSha='b'.repeat(64);
const actor=(extra={})=>({id:'7',networkId:'1',branches:['10'],roles:['migration-operator'],superuser:false,access:{...testAccess(['administrator']),allBranches:false},allowedActions:['WF-35'],...extra});
const source={network_id:'1',client_id:'42',branch_id:'10',stage_id:'50',source_id:'60',origin:'import',source_system:'amocrm',source_tenant:'epilaniya:amocrm:main',source_record_id:'12345',source_pipeline:'Новые',source_stage:'Новая',source_channel_raw:'',source_company_yclients_id:'1',source_created_at_local:'2026-09-01T12:00:00',source_updated_at_local:'2026-09-01T12:00:00',source_file_sha256:sha,source_csv_record_ordinal:'2',source_row_sha256:rowSha};
const request={networkId:'1',mode:'preview',sourceTenant:source.source_tenant,sourceFileId:'900',sourceFileSha256:sha,budgetUpdates:[{leadId:'100',branchId:'10',sourceRecordId:'12345',sourceCsvRecordOrdinal:'2',sourceRowSha256:rowSha,budgetMinor:'225000',expectedRevision:1}]};
const errorCode=code=>error=>error.code===code;
const backupReference=path.join(ROOT,'.runtime/backups/20260926T030833Z');

function fixture(values=source){
 const registry={namespaceID:'1',modules:{leads:{moduleID:'2',table:'compose_record',fields:[{name:'source_planned_budget_minor',fieldID:'99'}]},branches:{moduleID:'3',table:'compose_record'}}};
 const row={id:'100',revision:1,meta:{epilaniyaBranchIds:['10']},owned_by:'7',values:encode('leads',values)};
 const branch={id:'10',revision:1,meta:{epilaniyaBranchIds:[]},owned_by:'7',values:encode('branches',{network_id:'1',code:'YC-1',name:'Филиал'})};
 const audit=[];let updates=0;
 const tx={networkId:'1',registry,module:handle=>({...registry.modules[handle],definition:definitions[handle]}),
  async get(handle,id){if(handle==='leads'){assert.equal(id,'100');return decode(handle,row);}if(handle==='branches'){assert.equal(id,'10');return decode(handle,branch);}throw new Error('unknown module');},
  async lock(key){assert.match(key,/amocrm-budget/);},
  async query(sql,args){
   assert.match(sql,/^UPDATE "compose_record" SET "values"=jsonb_set/);
   assert.match(sql,/revision=revision\+1/);
   assert.ok(!sql.includes('stage_id')&&!sql.includes('source_row_sha256'));
   if(Number(args[5])!==row.revision)return {rowCount:0};
   row.values.source_planned_budget_minor=JSON.parse(args[0]);row.revision++;updates++;
   return{rowCount:1,rows:[{revision:row.revision}]};
  },
  async audit(...args){audit.push(args);},
 };
 return{tx,row,audit,updates:()=>updates};
}

test('WF-35 preview/apply verifies source, changes only information field and audits once',async()=>{
 const f=fixture(),raw=structuredClone(f.row.values);let checks=0;
 const verifySource=async()=>{checks++;};
 const preview=await supplementAmocrmLeadBudgets(f.tx,actor(),request,{verifySource});
 assert.equal(preview.verified,1);assert.equal(preview.planned,1);assert.equal(preview.applied,0);
 assert.equal(f.updates(),0);
 const applied=await supplementAmocrmLeadBudgets(f.tx,actor(),{...request,mode:'apply',confirm:true,previewHash:preview.previewHash,backupReference},{verifySource});
 assert.equal(applied.applied,1);assert.equal(checks,2);assert.equal(f.updates(),1);
 assert.equal(f.row.revision,2);assert.deepEqual({...f.row.values,source_planned_budget_minor:undefined},{...raw,source_planned_budget_minor:undefined});
 assert.deepEqual(f.row.values.source_planned_budget_minor,['225000']);
 assert.equal(f.audit[0][2],'source_budget_supplement');
 assert.throws(()=>authorizeEdit(actor({access:testAccess(['manager'])}),'leads',{source_planned_budget_minor:'1'}),errorCode('COMMAND_REQUIRED'));
 assert.equal(definitions.leads.fields.find(field=>field.name==='source_planned_budget_minor').read_only,true);
 assert.doesNotThrow(()=>authorizeCommand(actor(),'WF-35'));
 assert.throws(()=>authorizeCommand(actor({allowedActions:[]}), 'WF-35'),errorCode('ROLE_FORBIDDEN'));
 const second={...request,budgetUpdates:[{...request.budgetUpdates[0],expectedRevision:2}]};
 const repeat=await supplementAmocrmLeadBudgets(f.tx,actor(),second,{verifySource});
 assert.equal(repeat.planned,0);assert.equal(repeat.skipped,1);
 await authorizeReplay(f.tx,actor(),second);
 assert.equal(f.updates(),1);
});

test('WF-35 refuses changed provenance, branch, revision, conflicting budget and forged amount shape',async()=>{
 const verifySource=async()=>{};
 const bad=fixture({...source,source_row_sha256:'c'.repeat(64)});
 await assert.rejects(()=>supplementAmocrmLeadBudgets(bad.tx,actor(),request,{verifySource}),errorCode('BUDGET_LEAD_PROVENANCE_MISMATCH'));
 assert.equal(bad.updates(),0);
 const wrongBranch=fixture();
 await assert.rejects(()=>supplementAmocrmLeadBudgets(wrongBranch.tx,actor(),{...request,budgetUpdates:[{...request.budgetUpdates[0],branchId:'11'}]},{verifySource}),errorCode('BUDGET_LEAD_BRANCH_MISMATCH'));
 const remappedBranch=fixture({...source,source_company_yclients_id:'2'});
 await assert.rejects(()=>supplementAmocrmLeadBudgets(remappedBranch.tx,actor(),request,{verifySource}),errorCode('BUDGET_LEAD_BRANCH_MISMATCH'));
 const blocked=fixture();
 await assert.rejects(()=>supplementAmocrmLeadBudgets(blocked.tx,actor({branches:['11']}),request,{verifySource}),errorCode('BRANCH_FORBIDDEN'));
 await assert.rejects(()=>authorizeReplay(blocked.tx,actor({branches:['11']}),request),errorCode('BRANCH_FORBIDDEN'));
 const changed=fixture();changed.row.revision=2;
 await assert.rejects(()=>supplementAmocrmLeadBudgets(changed.tx,actor(),request,{verifySource}),errorCode('REVISION_CONFLICT'));
 const invalidBackup=fixture();
 await assert.rejects(()=>supplementAmocrmLeadBudgets(invalidBackup.tx,actor(),{...request,mode:'apply',confirm:true,previewHash:'a'.repeat(64),backupReference:'/tmp/not-a-backup'},{verifySource}),errorCode('BUDGET_BACKUP_REFERENCE_INVALID'));
 const existing=fixture({...source,source_planned_budget_minor:'1'});
 await assert.rejects(()=>supplementAmocrmLeadBudgets(existing.tx,actor(),request,{verifySource}),errorCode('BUDGET_ALREADY_DIFFERS'));
 for(const budgetMinor of ['-1','1.00','01','1000000000000000']){
  const f=fixture();await assert.rejects(()=>supplementAmocrmLeadBudgets(f.tx,actor(),{...request,budgetUpdates:[{...request.budgetUpdates[0],budgetMinor}]},{verifySource}),errorCode('BUDGET_ROW_INVALID'));
 }
 const noField=fixture();noField.tx.registry.modules.leads.fields=[];
 await assert.rejects(()=>supplementAmocrmLeadBudgets(noField.tx,actor(),request,{verifySource}),errorCode('BUDGET_FIELD_NOT_PROVISIONED'));
});

test('WF-35 PostgreSQL write changes only the planned amount and revision',{skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
 const db=new Database(),client=await db.pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('CREATE TEMP TABLE budget_lead_test (id bigint,rel_module bigint,rel_namespace bigint,revision integer,meta jsonb,owned_by bigint,updated_by bigint,created_at timestamptz,updated_at timestamptz,deleted_at timestamptz,"values" jsonb) ON COMMIT DROP');
  const registry={namespaceID:'1',modules:{leads:{moduleID:'2',table:'budget_lead_test',fields:[{name:'source_planned_budget_minor',fieldID:'99'}]},branches:{moduleID:'3',table:'budget_lead_test'}}};
  const tx=new Transaction(client,registry,{actorId:'7',networkId:'1'});
  const audit=[];tx.audit=async(...args)=>audit.push(args);
  await tx.query('INSERT INTO budget_lead_test (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,"values") VALUES (100,2,1,1,$1,7,now(),$2)',[
   JSON.stringify({epilaniyaBranchIds:['10']}),JSON.stringify(encode('leads',source)),
  ]);
  await tx.query('INSERT INTO budget_lead_test (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,"values") VALUES (10,3,1,1,$1,7,now(),$2)',[
   JSON.stringify({epilaniyaBranchIds:[]}),JSON.stringify(encode('branches',{network_id:'1',code:'YC-1',name:'Филиал'})),
  ]);
  const before=(await tx.query('SELECT "values" FROM budget_lead_test WHERE id=100')).rows[0].values;
  const verifySource=async()=>{};
  const preview=await supplementAmocrmLeadBudgets(tx,actor(),request,{verifySource});
  const applied=await supplementAmocrmLeadBudgets(tx,actor(),{...request,mode:'apply',confirm:true,previewHash:preview.previewHash,backupReference},{verifySource});
  assert.equal(applied.applied,1);
  const saved=(await tx.query('SELECT revision,"values" FROM budget_lead_test WHERE id=100')).rows[0];
  assert.equal(saved.revision,2);
  assert.deepEqual(saved.values,{...before,source_planned_budget_minor:['225000']});
  assert.equal(audit.length,1);
  await client.query('ROLLBACK');
 }finally{client.release();await db.close();}
});
