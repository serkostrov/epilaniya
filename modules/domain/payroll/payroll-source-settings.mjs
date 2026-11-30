import {createHash} from 'node:crypto';
import {requireThat,DomainError} from '../errors.mjs';
import {stable} from '../math.mjs';

export const PAYROLL_SETTINGS_PROFILE='yclients-payroll-settings-v1';
export const PAYROLL_SETTINGS_FORMAT='epilaniya.yclients-payroll-settings.v1';
export const PAYROLL_SOURCE_GRAPH_FORMAT='payrollgraph.v1';
const MAX_ROWS=1000,ID=/^[0-9]+$/,HASH=/^[a-f0-9]{64}$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const identity=(tenant,id)=>`${tenant}:${id}`;
const exact=(record,expected)=>Object.entries(expected).every(([name,value])=>hash(record[name]??null)===hash(value??null));
const text=value=>typeof value==='string'&&value.trim().length>0;
const sourceId=value=>typeof value==='string'&&ID.test(value)&&value!=='0';
const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const instant=value=>typeof value==='string'&&date(value.slice(0,10))&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const overlaps=(a,b)=>a.valid_from<=(b.valid_to??'9999-12-31')&&b.valid_from<=(a.valid_to??'9999-12-31');

function requestPacket(tx,actor,r){
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN','Нет права импорта',403);
 requireThat(['preview','apply'].includes(r.mode)&&(r.profile??r.mappingVersion)===PAYROLL_SETTINGS_PROFILE&&r.sourceSystem==='yclients','PAYROLL_SOURCE_REQUEST_INVALID','Укажите профиль импорта настроек YCLIENTS');
 const p=r.packet;
 requireThat(object(p)&&[PAYROLL_SETTINGS_FORMAT,PAYROLL_SETTINGS_PROFILE].includes(p.format)&&p.sourceSystem==='yclients'&&instant(p.capturedAt)&&HASH.test(p.sourceHash??''),'PAYROLL_SOURCE_PACKET_INVALID','Нужен сохранённый срез настроек с датой и SHA-256');
 for(const key of ['branches','rules','criteria','schemes','assignments'])requireThat(Array.isArray(p[key]),'PAYROLL_SOURCE_PACKET_INVALID','Пакет должен содержать массивы исходного графа',422,{field:key});
 requireThat(p.branches.length>0&&p.schemes.length>0&&p.rules.length+p.criteria.length+p.schemes.length+p.assignments.length+p.branches.length<=MAX_ROWS,'PAYROLL_SOURCE_PACKET_LIMIT','Пакет настроек пуст или превышает допустимый размер');
 for(const b of p.branches)requireThat(object(b)&&sourceId(b.sourceTenant)&&sourceId(b.branchId),'PAYROLL_SOURCE_BRANCH_INVALID','Нужно точное сопоставление филиала');
 for(const [kind,items]of [['rule',p.rules],['criterion',p.criteria]])for(const item of items){
  requireThat(object(item)&&sourceId(item.sourceTenant)&&sourceId(item[kind==='rule'?'sourceRuleId':'sourceCriterionId'])&&text(item.name)&&object(item[kind==='rule'?'ruleJson':'criterionJson'])&&HASH.test(item.sourceHash??''),'PAYROLL_SOURCE_RULE_INVALID','Правило или критерий не содержит исходного ID, JSON и SHA-256');
 }
 for(const s of p.schemes){
  requireThat(object(s)&&sourceId(s.sourceTenant)&&sourceId(s.sourceSchemeId)&&text(s.name)&&(text(s.schemeType)||Number.isSafeInteger(s.schemeType))&&Array.isArray(s.conditionalRules),'PAYROLL_SOURCE_SCHEME_INVALID','Схема должна сохранять исходный ID, тип и список условных правил');
  for(const c of s.conditionalRules)requireThat(object(c),'PAYROLL_SOURCE_SCHEME_INVALID','Условное правило должно быть объектом');
 }
 for(const a of p.assignments)requireThat(object(a)&&sourceId(a.sourceTenant)&&sourceId(a.sourceSchemeId)&&sourceId(a.sourceEmployeeId)&&sourceId(a.employeeId)&&text(a.sourceAssignmentKey)&&date(a.validFrom)&&(a.validTo===undefined||a.validTo===null||date(a.validTo)&&a.validFrom<=a.validTo),'PAYROLL_SOURCE_ASSIGNMENT_INVALID','Назначение должно сохранять сотрудника, схему и существующие включительные даты');
 const links=p.schemes.reduce((n,s)=>n+1+s.conditionalRules.length,0);
 requireThat(links+p.rules.length+p.criteria.length+p.schemes.length+p.assignments.length<=MAX_ROWS,'PAYROLL_SOURCE_PACKET_LIMIT','Граф настроек превышает допустимый размер');
 requireThat(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&r.sourceFileIds.every(sourceId)&&new Set(r.sourceFileIds).size===r.sourceFileIds.length&&object(r.checksums)&&r.sourceFileIds.every(id=>HASH.test(r.checksums[id]??'')),'IMPORT_CHECKSUM_REQUIRED','Нужны исходные файлы и SHA-256');
 if(r.mode==='apply')requireThat(r.confirm===true&&HASH.test(r.previewHash??'')&&text(r.backupReference),'IMPORT_APPROVAL_REQUIRED','Нужны подтверждённый предпросмотр и резервная копия');
 return structuredClone(p);
}

async function defaultDependencies(){
 const [{verifyImportPacket},{verifyPayrollBackup},auth,{validateYclientsPayrollRule}]=await Promise.all([import('../operations/operations.mjs'),import('./payroll-backup-verifier.mjs'),import('../access/auth.mjs'),import('./payroll-yclients-calculator.mjs')]);
 requireThat(typeof verifyImportPacket==='function','IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED','Проверка импортного пакета не подключена',503);
 return{verifyPacket:verifyImportPacket,verifyBackup:verifyPayrollBackup,requireRecord:auth.requireRecord,requireBranch:auth.requireBranch,validateRule:validateYclientsPayrollRule};
}

/**
 * The command engine owns the transaction/savepoint and operation receipt.
 * Source versions describe rules as observed at capturedAt. Original assignment
 * dates do not assert that today's rates applied throughout their history.
 * The factory is for isolated tests; production uses only trusted module helpers.
 */
export function createPayrollSettingsImporter(provided){
 return async function importSettings(tx,actor,r,{key}={}){
  const p=requestPacket(tx,actor,r),d=provided??await defaultDependencies();
  requireThat(typeof d.verifyPacket==='function'&&typeof d.verifyBackup==='function'&&typeof d.validateRule==='function','IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED','Не подключена проверка файлов, резервной копии или исходных правил',503);
  const fileEvidence=await d.verifyPacket(tx,actor,r,{packet:p,privateImportRequired:true});
  await tx.lock(`payroll-source-settings:${tx.networkId}`);
  for(const tenant of [...new Set(p.branches.map(b=>b.sourceTenant))].sort())await tx.lock(`import:${tx.networkId}:yclients:${tenant}`);
  const issues=[],unmapped=[],conflicts=[],state=[],branches=new Map(),rules=new Map(),criteria=new Map(),schemes=new Map(),assignments=[],nodes=[];
  const issue=(code,details={},kind='unmapped')=>{const entry={code,...details};issues.push(entry);(kind==='conflict'?conflicts:unmapped).push(entry);};
  const visible=(handle,row)=>{
   requireThat(row&&row.network_id===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к исходной записи сети',403);d.requireRecord(actor,row);
   if(handle==='employees'&&!actor.superuser&&!actor.access?.allEmployees)requireThat(row.recordID===actor.employeeId,'EMPLOYEE_FORBIDDEN','Нет доступа к сотруднику',403);
   state.push({module:handle,id:row.recordID,revision:row.revision,hash:hash(row)});return row;
  };
  const list=async(handle,where)=>{
   const rows=await tx.list(handle,{where,limit:MAX_ROWS+1});requireThat(rows.length<=MAX_ROWS,'PAYROLL_SOURCE_SCAN_LIMIT','Область сверки превышает допустимый размер',503);
   const locked=[];
   for(const row of rows){const current=r.mode==='apply'?await tx.get(handle,row.recordID,{lock:true}):row;locked.push(visible(handle,current));}
   return locked;
  };
  const get=async(handle,id)=>{const row=await tx.get(handle,id,{optional:true,lock:r.mode==='apply'});return row?visible(handle,row):null;};
  const alias=async(tenant,kind,id)=>{
   const rows=await list('external_ids',{source_system:'yclients',source_tenant:tenant,entity_kind:kind,external_id:id});
   if(rows.length>1){issue('PAYROLL_SOURCE_MAPPING_AMBIGUOUS',{sourceTenant:tenant,entityKind:kind,sourceId:id},'conflict');return null;}
   return rows[0]??null;
  };
  const reserve=(map,key,value,kind)=>{if(map.has(key)){issue('PAYROLL_SOURCE_DUPLICATE',{entityKind:kind,sourceKey:key},'conflict');return false;}map.set(key,value);return true;};
  for(const b of p.branches){
   if(!reserve(branches,b.sourceTenant,b,'branches'))continue;
   d.requireBranch(actor,b.branchId);const branch=await get('branches',b.branchId);
   const mappings=await list('external_ids',{source_system:'yclients',entity_kind:'branches',external_id:b.sourceTenant,target_module:'branches'});
   if(!branch||branch.active===false||mappings.length!==1||mappings[0].target_record_id!==b.branchId)issue('PAYROLL_SOURCE_BRANCH_UNMAPPED',{sourceTenant:b.sourceTenant,branchId:b.branchId});
  }
  const branchFor=tenant=>{const b=branches.get(tenant);if(!b)issue('PAYROLL_SOURCE_BRANCH_UNMAPPED',{sourceTenant:tenant});return b?.branchId;};
  const inspectNode=async node=>{
   const mapping=await alias(node.tenant,node.module,node.sourceId);
   if(mapping){
    const record=mapping.target_module===node.module?await get(node.module,mapping.target_record_id):null;
    if(!record||record.publication_state!=='published'||!exact(record,node.compare))issue('PAYROLL_SOURCE_CHANGED_CONFLICT',{entityKind:node.module,sourceTenant:node.tenant,sourceId:node.sourceId},'conflict');
    else node.record=record;
   }else{
    const peers=await list(node.module,{policy_key:node.data.policy_key});
    if(peers.length)issue('PAYROLL_SOURCE_UNMAPPED_VERSION_CONFLICT',{entityKind:node.module,sourceTenant:node.tenant,sourceId:node.sourceId},'conflict');
   }
   nodes.push(node);return node;
  };
  for(const [kind,items,map,module,idField,jsonField]of [
   ['rule',p.rules,rules,'payroll_rules','sourceRuleId','ruleJson'],
   ['criterion',p.criteria,criteria,'payroll_criteria','sourceCriterionId','criterionJson'],
  ])for(const row of items){
   const key=identity(row.sourceTenant,row[idField]);if(map.has(key)){issue('PAYROLL_SOURCE_DUPLICATE',{entityKind:kind,sourceKey:key},'conflict');continue;}
   if(kind==='rule')try{
    requireThat(row.ruleJson.sourceTenant===row.sourceTenant&&row.ruleJson.sourceRuleId===row.sourceRuleId,'PAYROLL_SOURCE_RULE_IDENTITY_MISMATCH','Исходные ID правила не совпадают с нормализованным JSON');
    d.validateRule(row.ruleJson);
   }catch(error){
    if(!(error instanceof DomainError))throw error;
    issue('PAYROLL_SOURCE_RULE_NOT_ELIGIBLE',{sourceTenant:row.sourceTenant,sourceRuleId:row.sourceRuleId,ruleIssue:error.code});
   }
   const field=kind==='rule'?'source_rule_id':'source_criterion_id',payloadField=kind==='rule'?'rule_json':'criterion_json';
   const data={branch_id:branchFor(row.sourceTenant),source_tenant:row.sourceTenant,[field]:row[idField],name:row.name,[payloadField]:row[jsonField],source_hash:row.sourceHash,policy_key:`yclients:${row.sourceTenant}:${kind}:${row[idField]}`,version:'1',effective_from:p.capturedAt};
   data.content_hash=hash({kind,source:row,effective_from:p.capturedAt});
   map.set(key,await inspectNode({module,tenant:row.sourceTenant,sourceId:row[idField],data,compare:data}));
  }
  for(const s of p.schemes){
   const key=identity(s.sourceTenant,s.sourceSchemeId);if(schemes.has(key)){issue('PAYROLL_SOURCE_DUPLICATE',{entityKind:'scheme',sourceKey:key},'conflict');continue;}
   const branchId=branchFor(s.sourceTenant),links=[];
   const addLink=(ruleId,criterionId,sortOrder,source)=>{
    if(!sourceId(ruleId)){issue('PAYROLL_SOURCE_RULE_UNMAPPED',{sourceTenant:s.sourceTenant,sourceSchemeId:s.sourceSchemeId,sourceRuleId:ruleId??null});return;}
    const rule=rules.get(identity(s.sourceTenant,ruleId)),criterion=criterionId?criteria.get(identity(s.sourceTenant,criterionId)):null;
    if(!rule)issue('PAYROLL_SOURCE_RULE_UNMAPPED',{sourceTenant:s.sourceTenant,sourceSchemeId:s.sourceSchemeId,sourceRuleId:ruleId});
    if(criterionId&&!criterion)issue('PAYROLL_SOURCE_CRITERION_UNMAPPED',{sourceTenant:s.sourceTenant,sourceSchemeId:s.sourceSchemeId,sourceCriterionId:criterionId});
    links.push({rule,criterion,ruleId,criterionId:criterionId??null,sortOrder,source});
   };
   addLink(s.standardRuleId,null,0,{kind:'standard'});
   s.conditionalRules.forEach((condition,i)=>{
    const ruleId=condition.sourceRuleId??condition.ruleId,criterionId=condition.sourceCriterionId??condition.criterionId;
    if(!sourceId(criterionId))issue('PAYROLL_SOURCE_CRITERION_UNMAPPED',{sourceTenant:s.sourceTenant,sourceSchemeId:s.sourceSchemeId,conditionalRule:i});
    addLink(ruleId,criterionId,i+1,condition);
   });
   const sourceAssignments=p.assignments.filter(a=>a.sourceTenant===s.sourceTenant&&a.sourceSchemeId===s.sourceSchemeId);
   const sourceScheme={...s,capturedAt:p.capturedAt,sourcePacketHash:p.sourceHash,originalRateVersionUnknown:true};
   const graph={format:PAYROLL_SOURCE_GRAPH_FORMAT,source_scheme:sourceScheme,assignments:sourceAssignments,links:links.map(l=>({sourceRuleId:l.ruleId,sourceCriterionId:l.criterionId,sortOrder:l.sortOrder,ruleHash:l.rule?.data.content_hash??null,criterionHash:l.criterion?.data.content_hash??null,source:l.source}))};
   const data={source_tenant:s.sourceTenant,source_scheme_id:s.sourceSchemeId,source_scheme_json:sourceScheme,source_hash:hash(s),calculation_mode:'yclients_v1',name:s.name,policy_key:`yclients:${s.sourceTenant}:scheme:${s.sourceSchemeId}`,version:'1',effective_from:p.capturedAt,currency:'RUB',rounding_json:{source_mode:'yclients_v1',verified:false},refund_adjustment_json:{source_mode:'yclients_v1',verified:false},test_cases_json:[],content_hash:hash(graph)};
   const node=await inspectNode({module:'motivation_schemes',tenant:s.sourceTenant,sourceId:s.sourceSchemeId,data,compare:data,branchId,links,graph});
   if(node.record){
    const existing=await list('payroll_scheme_rules',{scheme_id:node.record.recordID});
    const wanted=links.filter(l=>l.rule?.record&&(!l.criterionId||l.criterion?.record)).map(l=>({scheme_id:node.record.recordID,rule_id:l.rule.record.recordID,criterion_id:l.criterion?.record?.recordID??null,sort_order:String(l.sortOrder),branch_id:branchId}));
    if(existing.length!==links.length||wanted.length!==links.length||wanted.some(w=>!existing.some(e=>exact(e,w))))issue('PAYROLL_SOURCE_GRAPH_CHANGED',{sourceTenant:s.sourceTenant,sourceSchemeId:s.sourceSchemeId},'conflict');
   }
   schemes.set(key,node);
  }
  const employeeAssignments=new Map(),assignmentKeys=new Set();
  for(const a of p.assignments){
   const key=identity(a.sourceTenant,a.sourceAssignmentKey);if(assignmentKeys.has(key)){issue('PAYROLL_SOURCE_DUPLICATE',{entityKind:'assignment',sourceKey:key},'conflict');continue;}assignmentKeys.add(key);
   const branchId=branchFor(a.sourceTenant),scheme=schemes.get(identity(a.sourceTenant,a.sourceSchemeId)),employee=await get('employees',a.employeeId),mapping=await alias(a.sourceTenant,'employees',a.sourceEmployeeId);
   if(!employee||!mapping||mapping.target_module!=='employees'||mapping.target_record_id!==a.employeeId)issue('PAYROLL_SOURCE_EMPLOYEE_UNMAPPED',{sourceTenant:a.sourceTenant,sourceEmployeeId:a.sourceEmployeeId,employeeId:a.employeeId});
   if(!scheme)issue('PAYROLL_SOURCE_SCHEME_UNMAPPED',{sourceTenant:a.sourceTenant,sourceSchemeId:a.sourceSchemeId});
   const membership=employee?await list('employee_branches',{employee_id:a.employeeId,branch_id:branchId}):[];
   if(!membership.some(row=>row.active===true))issue('PAYROLL_SOURCE_EMPLOYEE_BRANCH_UNMAPPED',{sourceTenant:a.sourceTenant,sourceEmployeeId:a.sourceEmployeeId,employeeId:a.employeeId,branchId});
   const data={employee_id:a.employeeId,branch_id:branchId,valid_from:a.validFrom,valid_to:a.validTo??null,individual_parameters_json:{},source_tenant:a.sourceTenant,source_employee_id:a.sourceEmployeeId,source_assignment_key:a.sourceAssignmentKey};
   const priorAlias=await alias(a.sourceTenant,'employee_motivation',a.sourceAssignmentKey);let record=null;
   if(priorAlias){record=priorAlias.target_module==='employee_motivation'?await get('employee_motivation',priorAlias.target_record_id):null;if(!record||!scheme?.record||!exact(record,{...data,scheme_id:scheme.record.recordID}))issue('PAYROLL_SOURCE_ASSIGNMENT_CHANGED',{sourceTenant:a.sourceTenant,sourceAssignmentKey:a.sourceAssignmentKey},'conflict');}
   if(!employeeAssignments.has(a.employeeId))employeeAssignments.set(a.employeeId,await list('employee_motivation',{employee_id:a.employeeId}));
   const plan={source:a,data,scheme,record};
   const candidates=[...employeeAssignments.get(a.employeeId),...assignments.filter(x=>x.data.employee_id===a.employeeId).map(x=>x.data)];
   if(candidates.some(row=>(!record||row.recordID!==record.recordID)&&(!row.branch_id||row.branch_id===branchId)&&overlaps(data,row)))issue('PAYROLL_SOURCE_ASSIGNMENT_OVERLAP',{employeeId:a.employeeId,branchId,sourceAssignmentKey:a.sourceAssignmentKey},'conflict');
   assignments.push(plan);
  }
  const counts={rules:rules.size,criteria:criteria.size,schemes:schemes.size,schemeRules:[...schemes.values()].reduce((n,s)=>n+s.links.length,0),assignments:assignments.length};
  const scope={actorId:actor.id,networkId:tx.networkId,branches:actor.branches,access:actor.access,allowedActions:actor.allowedActions};
  const previewHash=hash({profile:PAYROLL_SETTINGS_PROFILE,packet:p,sourceFileIds:r.sourceFileIds,checksums:r.checksums,fileEvidence:fileEvidence??null,backupReference:r.backupReference??null,scope,state:state.sort((a,b)=>`${a.module}:${a.id}`.localeCompare(`${b.module}:${b.id}`))});
  const result={ready:issues.length===0,settingsEligible:issues.length===0,applyReady:issues.length===0&&text(r.backupReference),payrollReady:false,originalRateVersionUnknown:true,asObservedAt:p.capturedAt,previewHash,counts,unmapped,conflicts,issues,inserted:0,skipped:nodes.filter(n=>n.record).length+assignments.filter(a=>a.record).length+[...schemes.values()].filter(s=>s.record).reduce((n,s)=>n+s.links.length,0),sourceGraphHashes:[...schemes.values()].map(s=>({format:PAYROLL_SOURCE_GRAPH_FORMAT,sourceTenant:s.tenant,sourceSchemeId:s.sourceId,hash:s.data.content_hash}))};
  if(r.mode==='preview')return{run:null,...result};
  requireThat(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED','Настройки, сопоставления, права или исходные файлы изменились после предпросмотра',409);
  requireThat(result.ready,'IMPORT_HAS_ISSUES','Исправьте несопоставленные записи или конфликты до применения',422,{issues});
  requireThat(tx.operationId,'OPERATION_REQUIRED','Импорт выполняется внутри канонической бизнес-операции',409);
  await d.verifyBackup(r.backupReference,{tx,actorId:actor.id,networkId:tx.networkId,operationKey:key,request:r,attachmentHashes:fileEvidence?.files?.map(file=>file.sha256)});
  // Revisions and exact field comparisons were captured before any mutation.
  // All writes below commit or roll back together under the engine savepoint.
  const run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:PAYROLL_SETTINGS_PROFILE,mode:'apply',state:'succeeded',counts_json:{...counts,sourcePacketHash:p.sourceHash,capturedAt:p.capturedAt,originalRateVersionUnknown:true,sourceGraphHashes:result.sourceGraphHashes},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:new Date().toISOString(),finished_at:new Date().toISOString()});
  const created=[];
  const createAlias=async(module,tenant,sourceId,record)=>tx.create('external_ids',{source_system:'yclients',source_tenant:tenant,entity_kind:module,external_id:sourceId,target_module:module,target_record_id:record.recordID,import_run_id:run.recordID},{audit:true});
  for(const node of nodes){
   if(node.record)continue;
   node.record=await tx.create(node.module,{...node.data,publication_state:'draft'},{audit:true});created.push(node);
   await createAlias(node.module,node.tenant,node.sourceId,node.record);result.inserted++;
  }
  for(const scheme of schemes.values())if(created.includes(scheme))for(const link of scheme.links){
   await tx.create('payroll_scheme_rules',{scheme_id:scheme.record.recordID,rule_id:link.rule.record.recordID,criterion_id:link.criterion?.record?.recordID??null,sort_order:String(link.sortOrder),branch_id:scheme.branchId},{audit:true});result.inserted++;
  }
  for(const node of created)node.record=await tx.update(node.module,node.record.recordID,{publication_state:'published',published_by:actor.id,published_at:new Date().toISOString(),content_hash:node.data.content_hash},{expectedRevision:node.record.revision,audit:true});
  for(const assignment of assignments){
   if(assignment.record)continue;
   const record=await tx.create('employee_motivation',{...assignment.data,scheme_id:assignment.scheme.record.recordID},{audit:true});
   await createAlias('employee_motivation',assignment.source.sourceTenant,assignment.source.sourceAssignmentKey,record);result.inserted++;
  }
  return{run,...result};
 };
}

export const importPayrollSettings=createPayrollSettingsImporter();
