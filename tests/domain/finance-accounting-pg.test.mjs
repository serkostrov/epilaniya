import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {definitions} from '../../modules/domain/config.mjs';
import {encode,decode} from '../../modules/domain/store.mjs';
import {readFinanceAccounting} from '../../modules/domain/finance/finance-accounting.mjs';

const enabled=process.env.EPILANIYA_ACCOUNTING_PG_TEST==='1';
test('management accounting executes scoped snapshot SQL against PostgreSQL with reversals and supersession',{skip:!enabled},async()=>{
 const pool=new pg.Pool();const client=await pool.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await client.query('CREATE TEMP TABLE audit_records (id bigint PRIMARY KEY, rel_module bigint, rel_namespace bigint, deleted_at timestamptz, "values" jsonb, meta jsonb, revision integer DEFAULT 1) ON COMMIT DROP');
  const handles=Object.keys(definitions);
  const module=handle=>({moduleID:String(handles.indexOf(handle)+1),table:'audit_records',definition:definitions[handle]});
  const tx={networkId:'1',registry:{namespaceID:'50'},module,query:(sql,args)=>client.query(sql,args),get:async(handle,id)=>{const result=await client.query('SELECT * FROM audit_records WHERE id=$1 AND rel_module=$2',[id,module(handle).moduleID]);return decode(handle,result.rows[0]);}};
  const actor={id:'1',networkId:'1',superuser:true,roles:['owner'],branches:['2']};
  const insert=async(handle,id,values,meta={epilaniyaBranchIds:['2']})=>client.query('INSERT INTO audit_records (id,rel_module,rel_namespace,"values",meta) VALUES ($1,$2,50,$3,$4)',[id,module(handle).moduleID,encode(handle,{network_id:'1',...values}),meta]);
  await insert('branches','2',{name:'Synthetic branch'});
  const run={kind:'accounting',state:'succeeded',activated_at:'2026-11-11T00:00:00Z',period_from:'2026-11-01',period_to:'2026-11-11',scope_json:{series:'audit-series',branchIds:['2']},policy_versions_json:{'7':{}},result_summary_json:{totals:{revenue_minor:'9007199254740991',expense_minor:'200'},entry_count:4,coverageCount:0,coverageIssues:[]}};
  await insert('calculation_runs','100',run);
  const common={branch_id:'2',accounting_policy_id:'7',calculation_run_id:'100',source_record_id:'9',recognized_at:'2026-11-11T00:00:00Z'};
  await insert('accounting_entries','200',{...common,kind:'revenue',source_entity:'sale_items',amount_minor:'9007199254740993'});
  await insert('accounting_entries','201',{...common,kind:'expense',source_entity:'expenses',amount_minor:'300'});
  await insert('accounting_entries','202',{...common,kind:'reversal',source_entity:'refund_items',reverses_id:'200',amount_minor:'-2'});
  await insert('accounting_entries','203',{...common,kind:'reversal',source_entity:'expenses',reverses_id:'201',amount_minor:'-100'});
  const result=await readFinanceAccounting(tx,actor,{runId:'100'});
  assert.deepEqual(result.report,{revenue_minor:'9007199254740991',expenses_minor:'200',result_minor:'9007199254740791',entry_count:4,complete:true});
  const branch=await readFinanceAccounting(tx,actor,{runId:'100',branchId:'2'});assert.equal(branch.report.result_minor,result.report.result_minor);
  await insert('accounting_entries','204',{...common,branch_id:'3',kind:'revenue',source_entity:'sale_items',amount_minor:'100'},{epilaniyaBranchIds:['3']});
  const restricted={...actor,superuser:false,access:{readableModules:['calculation_runs','accounting_entries','branches'],allBranches:false,allEmployees:true}};
  await assert.rejects(readFinanceAccounting(tx,restricted,{runId:'100'}),{code:'ACCOUNTING_REPORT_INCOMPLETE'});
  await client.query('DELETE FROM audit_records WHERE id=204');
  await client.query("UPDATE audit_records SET deleted_at=now() WHERE id=201");
  await assert.rejects(readFinanceAccounting(tx,actor,{runId:'100',branchId:'2'}),{code:'ACCOUNTING_REPORT_INCOMPLETE'});
  await client.query("UPDATE audit_records SET deleted_at=NULL WHERE id=201");
  await insert('calculation_runs','101',{...run,supersedes_id:'100'});
  const next=await readFinanceAccounting(tx,actor);assert.deepEqual(next.runs.map(r=>r.recordID),['101']);
  await assert.rejects(readFinanceAccounting(tx,actor,{runId:'100'}),{code:'ACCOUNTING_REPORT_INCOMPLETE'});
  await insert('calculation_runs','102',{...run,activated_at:null,scope_json:{series:'preview-series',branchIds:['2']}});
  assert.deepEqual((await readFinanceAccounting(tx,actor)).runs.map(r=>r.recordID),['101']);
  await client.query('ROLLBACK');
 }finally{client.release();await pool.end();}
});
