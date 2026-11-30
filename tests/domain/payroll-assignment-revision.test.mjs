import test from 'node:test';
import assert from 'node:assert/strict';
import {revisePayrollAssignment} from '../../modules/domain/payroll/payroll-assignment-revision.mjs';
import {importedPayrollAssignment, payrollAssignmentCorrection} from '../../modules/domain/payroll/payroll-assignment-source.mjs';
import {payrollPreviewFactsHash, payrollPreviewSettingsHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';
import {PAID_SOURCE_FORMAT} from '../../modules/domain/payroll/payroll-source-paid-read.mjs';

function fixture() {
 const workDate='2026-11-01', branch='20', employee='30', tenant='200', sourceEmployee='300', sourceKey='yclients:200:10:service:70';
 const hash='a'.repeat(64), cabinetHash='b'.repeat(64);
 const row=(recordID, data)=>({recordID,network_id:'1',revision:1,...data});
 const current=row('61',{branch_id:branch,employee_id:employee,scheme_id:'51',valid_from:'2026-10-15',source_tenant:tenant,
   source_employee_id:sourceEmployee,source_assignment_key:'scheme:500:employee:300:from:2026-10-15',individual_parameters_json:{}});
 const graph=(schemeId,linkId,ruleId,sourceSchemeId,sourceRuleId)=>{
  const effective='2026-10-01T00:00:00.000Z';
  const rule=row(ruleId,{branch_id:branch,source_tenant:tenant,source_rule_id:sourceRuleId,effective_from:effective,
   publication_state:'published',source_hash:hash,content_hash:hash,rule_json:{sourceTenant:tenant,sourceRuleId}});
  const scheme=row(schemeId,{source_tenant:tenant,source_scheme_id:sourceSchemeId,effective_from:effective,
   publication_state:'published',calculation_mode:'yclients_v1',source_hash:hash,content_hash:hash,
   source_scheme_json:{sourceTenant:tenant,sourceSchemeId,standardRuleId:sourceRuleId,capturedAt:effective,conditionalRules:[]}});
  const link=row(linkId,{branch_id:branch,scheme_id:schemeId,rule_id:ruleId,sort_order:'0'});
  return {schemes:[scheme],links:[link],rules:[rule]};
 };
 const oldGraph=graph('51','71','81','500','800'), newGraph=graph('52','72','82','501','801');
 const fact=row('42',{snapshot_id:'41',branch_id:branch,employee_id:employee,source_employee_id:sourceEmployee,work_date:workDate,fact_kind:'service',source_key:sourceKey,amount_minor:'10000'});
 const snapshot=row('41',{branch_id:branch,source_tenant:tenant,period_from:workDate,period_to:workDate,timezone:'Europe/Moscow',status:'source',
  source_format:PAID_SOURCE_FORMAT,source_hash:hash,coverage_json:{settingsHash:payrollPreviewSettingsHash({...oldGraph,assignments:[current]}),
   factsHash:payrollPreviewFactsHash([fact]),paidServiceProof:{sourceEmployeeId:sourceEmployee}}});
 const alias=(recordId,entity,externalId,target)=>row(recordId,{source_system:'yclients',source_tenant:tenant,entity_kind:entity,external_id:externalId,
  target_module:entity,target_record_id:target});
 const data={employee_motivation:[current],employees:[row(employee,{})],branches:[row(branch,{timezone:'Europe/Moscow',active:true})],
  employee_branches:[row('31',{employee_id:employee,branch_id:branch,active:true})],external_ids:[alias('21','branches',tenant,branch),alias('32','employees',sourceEmployee,employee)],
  motivation_schemes:[...oldGraph.schemes,...newGraph.schemes],payroll_scheme_rules:[...oldGraph.links,...newGraph.links],payroll_rules:[...oldGraph.rules,...newGraph.rules],
  payroll_source_snapshots:[snapshot],payroll_source_facts:[fact],payroll_periods:[],payroll_runs:[],payroll_lines:[],expenses:[]};
 const capturedAt='2026-11-13T01:00:00.000Z', staffName='Employee', title='Service';
 const cabinet={capturedAt,schemeSummary:{[tenant]:[['501','801',sourceEmployee,staffName,'01.11.2026',null]]},
  ruleUrls:{'801':{}}, daysByBranch:{[tenant]:[{date:'01.11.2026',staff:[staffName],rows:[['14:30',['15',['fa fa-usd',title,'15']]]]}]}};
 const evidence={format:'epilaniya.yclients-assignment-correction.v1',capturedAt,sourceSha256:cabinetHash,sourceTenant:tenant,
  sourceEmployeeId:sourceEmployee,sourceSchemeId:'501',sourceRuleId:'801',staffName,validFrom:workDate,
  services:[{sourceKey,workDate,time:'14:30',serviceTitle:title,amountMinor:'1500'}]};
 const request={networkId:'1',action:'assignment_revise',recordId:'61',expectedRevision:1,
  values:{branchId:branch,employeeId:employee,schemeId:'52',expectedSchemeRevision:1,validFrom:workDate,snapshots:[{id:'41',revision:1}],
   evidence,sourceFileId:'92',evidenceFileId:'91',evidenceFileSha256:hash,stage:'preview'}};
 const writes=[],locks=[];
 let id=100;
 const tx={networkId:'1',operationId:'90',async lock(key){locks.push(key);},
  async list(module,{where}) {return data[module].filter(item=>Object.entries(where).every(([key,value])=>item[key]===value));},
  async update(module,id,patch,options){writes.push({module,id,patch,options});const item=data[module].find(r=>r.recordID===id);Object.assign(item,patch,{revision:item.revision+1});return item;},
  async create(module,value,options){writes.push({module,value,options});const item=row(String(id++),value);data[module].push(item);return item;}};
 const line=amount_minor=>({source_entity:'payroll_source_facts',source_record_id:'42',base_minor:'10000',amount_minor,
  parameters_snapshot_json:{workDate,calculation:{sourceKey}}});
 const dependencies={authorize(){},get:(module,id)=>data[module].find(item=>item.recordID===id),
  verifyEvidence:async(_tx,_actor,attachments,options)=>{
   assert.equal(attachments.checksums['92'],cabinetHash);assert.equal(options.packet,evidence);assert.equal(options.privateImportRequired,true);
  },
  readSource:async()=>({source:cabinet}),preview:async(_tx,_actor,_selection,overlay)=>({lines:[line(overlay?'1500':'1200')]}),validateRule(){}};
 const run=()=>revisePayrollAssignment(tx,{id:'2'},request,dependencies);
 return {run,tx,data,request,dependencies,writes,locks,current,snapshot,fact,cabinet};
}

test('revision previews and binds the same source fact while retaining original dates and settings hash',async()=>{
 const f=fixture(), oldHash=f.snapshot.coverage_json.settingsHash, oldFacts=structuredClone(f.data.payroll_source_facts);
 const preview=await f.run();
 assert.deepEqual([preview.previousValidTo,preview.validFrom,preview.previousAmountMinor,preview.amountMinor,preview.deltaMinor],
  ['2026-10-31','2026-11-01','1200','1500','300']);
 assert.equal(f.writes.length,0);
 assert.deepEqual(f.locks,['payroll-source-settings:1','import:1:yclients:200','payroll-configuration:1','reporting:1','payroll-assignment:1:30']);
 Object.assign(f.request.values,{stage:'apply',previewHash:preview.previewHash});
 f.tx.operationId='93';
 const result=await f.run();
 assert.equal(result.newAssignmentId,'100');
 assert.deepEqual(f.writes.map(item=>item.module),['employee_motivation','employee_motivation','external_ids','payroll_source_snapshots']);
 assert.ok(f.writes.every(item=>item.options.audit));
 assert.equal(importedPayrollAssignment(f.current).valid_to,null);
 assert.equal(importedPayrollAssignment(f.data.employee_motivation[1]),null);
 assert.equal(payrollAssignmentCorrection(f.data.employee_motivation[1]).operationId,'93');
 assert.equal(f.snapshot.coverage_json.settingsHash,oldHash);
 assert.equal(f.snapshot.coverage_json.paidAssignmentBinding.previousSettingsHash,oldHash);
 assert.equal(f.snapshot.coverage_json.paidAssignmentBinding.assignmentId,'100');
 assert.notEqual(f.snapshot.coverage_json.paidAssignmentBinding.settingsHash,oldHash);
 assert.deepEqual(f.data.payroll_source_facts,oldFacts);
 await assert.rejects(f.run(),{code:'PAYROLL_ASSIGNMENT_REVISION_CONFLICT'});
});

test('revision fails closed before writing on stale settings, extra sources, or finalized payroll',async()=>{
 for(const [mutate,code] of [
  [f=>{f.snapshot.coverage_json.settingsHash='c'.repeat(64);},'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED'],
  [f=>{f.fact.source_key+='1';},'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED'],
  [f=>{f.request.values.snapshots[0].revision=2;},'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_SET'],
  [f=>{f.data.payroll_periods.push({recordID:'40',state:'closed',period_from:'2026-11-01',period_to:'2026-11-30'});},'PAYROLL_ASSIGNMENT_REVISION_FROZEN'],
  [f=>{f.data.expenses.push({employee_id:'30',payroll_run_id:'43'});},'PAYROLL_ASSIGNMENT_REVISION_FROZEN'],
  [f=>{f.cabinet.schemeSummary['200'][0][4]='02.11.2026';},'PAYROLL_ASSIGNMENT_REVISION_EVIDENCE'],
  [f=>{f.cabinet.daysByBranch['200'][0].rows[0][1][1][2]='16';},'PAYROLL_ASSIGNMENT_REVISION_EVIDENCE'],
  [f=>{Object.assign(f.request.values,{stage:'apply',previewHash:'f'.repeat(64)});},'PAYROLL_ASSIGNMENT_REVISION_PREVIEW_CHANGED'],
 ]) {
  const f=fixture();mutate(f);await assert.rejects(f.run(),{code});assert.equal(f.writes.length,0);
 }
});


function bindingFixture() {
 const f=fixture();
 const historical=importedPayrollAssignment(f.current);
 Object.assign(f.current,{valid_to:'2026-10-31',revision:2,
  individual_parameters_json:{importedDates:{from:historical.valid_from,to:null}}});
 const current={recordID:'62',network_id:'1',employee_id:'30',branch_id:'20',scheme_id:'52',
  revision:1,valid_from:'2026-11-01',valid_to:null,individual_parameters_json:{}};
 f.data.employee_motivation.push(current);
 f.request.recordId=current.recordID;
 f.request.action='assignment_bind';
 Object.assign(f.request.values,{previousAssignmentId:f.current.recordID,expectedPreviousRevision:f.current.revision});
 f.dependencies.preview=async(_tx,_actor,_selection,overlay)=>({lines:overlay?[{
  source_entity:'payroll_source_facts',source_record_id:'42',base_minor:'10000',amount_minor:'1500',
  parameters_snapshot_json:{workDate:'2026-11-01',calculation:{sourceKey:f.fact.source_key}},
 }]:[]});
 return {...f,historical:f.current,current};
}

test('binding restores source rows on the same appointment using its predecessor original settings',async()=>{
 const f=bindingFixture(),old=structuredClone(f.historical),fact=structuredClone(f.fact);
 const originalSettingsHash=f.snapshot.coverage_json.settingsHash;
 const preview=await f.run();
 assert.deepEqual([preview.action,preview.lineCount,preview.previousAmountMinor,preview.amountMinor,preview.deltaMinor],
  ['assignment_bind',1,'0','1500','1500']);
 assert.equal(f.writes.length,0);
 Object.assign(f.request.values,{stage:'apply',previewHash:preview.previewHash});
 const result=await f.run();
 assert.equal(result.newAssignmentId,'62');
 assert.equal(result.previousAssignmentId,'61');
 assert.deepEqual(f.writes.map(row=>row.module),['employee_motivation','external_ids','payroll_source_snapshots']);
 assert.ok(f.writes.every(row=>row.options.audit));
 assert.deepEqual(f.historical,old);
 assert.deepEqual(f.fact,fact);
 assert.equal(f.current.valid_from,'2026-11-01');
 assert.equal(f.current.scheme_id,'52');
 assert.equal(f.current.source_assignment_key,'scheme:501:employee:300:from:2026-11-01');
 assert.equal(f.snapshot.coverage_json.settingsHash,originalSettingsHash);
 assert.equal(f.snapshot.coverage_json.paidAssignmentBinding.previousSettingsHash,originalSettingsHash);
 assert.equal(f.snapshot.coverage_json.paidAssignmentBinding.previousAssignmentId,'61');
 assert.equal(f.snapshot.coverage_json.paidAssignmentBinding.assignmentId,'62');
 await assert.rejects(f.run(),{code:'PAYROLL_ASSIGNMENT_REVISION_CONFLICT'});
});

test('binding refuses a changed predecessor, preexisting alias, duplicate facts or an already visible amount',async()=>{
 for(const [mutate,code] of [
  [f=>{f.historical.revision++;},'PAYROLL_ASSIGNMENT_REVISION_CONFLICT'],
  [f=>{f.historical.individual_parameters_json.importedDates.from='2026-10-16';},'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED'],
  [f=>{f.data.external_ids.push({source_system:'yclients',source_tenant:'200',entity_kind:'employee_motivation',
    external_id:'scheme:501:employee:300:from:2026-11-01'});},'PAYROLL_ASSIGNMENT_REVISION_MAPPING'],
  [f=>{const other={...f.snapshot,recordID:'43',revision:1};const duplicate={...f.fact,recordID:'44',snapshot_id:'43'};
    f.data.payroll_source_snapshots.push(other);f.data.payroll_source_facts.push(duplicate);
    f.request.values.snapshots.push({id:'43',revision:1});},'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED'],
  [f=>{const next=f.dependencies.preview;f.dependencies.preview=(tx,actor,selection,overlay)=>next(tx,actor,selection,overlay??{});},
    'PAYROLL_ASSIGNMENT_REVISION_CONTROL_MISMATCH'],
 ]) {
  const f=bindingFixture();mutate(f);await assert.rejects(f.run(),{code});assert.equal(f.writes.length,0);
 }
});
