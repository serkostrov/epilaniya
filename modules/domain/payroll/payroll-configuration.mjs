import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {integer,stable} from '../math.mjs';
import {importedPayrollAssignment,payrollAssignmentCorrection} from './payroll-assignment-source.mjs';
import {publishPayrollBonusBasis} from './payroll-bonus-basis.mjs';

export const PAYROLL_CONFIGURATION_ACTIONS=['rule_draft_save','criterion_draft_save','scheme_draft_save','assignment_save','assignment_revise','assignment_bind','adjustment_save'];
export const PAYROLL_CRITERION_UNITS={services_revenue:'money_minor',goods_revenue:'money_minor',hours:'hours_scaled_10000'};
const LIMIT=1000,object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const id=value=>typeof value==='string'&&/^[1-9][0-9]*$/.test(value);
const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const owns=(value,key)=>Object.hasOwn(value,key);
const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number(value.slice(0,4))>=1&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const instant=value=>typeof value==='string'&&date(value.slice(0,10))&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const assignmentRevisionFields=['employeeId','branchId','schemeId','expectedSchemeRevision','validFrom','snapshots','evidence',
 'evidenceFileId','evidenceFileSha256','sourceFileId','stage','previewHash'];
const fields={
 rule_draft_save:['branchId','name','ruleJson','policyKey'],
 criterion_draft_save:['branchId','name','criterionJson','policyKey'],
 scheme_draft_save:['branchId','name','standardRuleId','conditionalLinks','rawScheme','policyKey'],
 assignment_save:['employeeId','branchId','schemeId','validFrom','validTo','individualParameters'],
 assignment_revise:assignmentRevisionFields,
 assignment_bind:[...assignmentRevisionFields,'previousAssignmentId','expectedPreviousRevision'],
 adjustment_save:['employeeId','branchId','kind','amountMinor','occurredAt','reason'],
};
const handles={rule_draft_save:'payroll_rules',criterion_draft_save:'payroll_criteria',scheme_draft_save:'motivation_schemes',assignment_save:'employee_motivation',assignment_revise:'employee_motivation',assignment_bind:'employee_motivation',adjustment_save:'payroll_adjustments'};
const publicationFields=new Set(['network_id','version','publication_state','published_by','published_at','content_hash','supersedes_id']);

/** Predicate units are explicit. Hours use fixed integer units of 1/10000 hour. */
export function validatePayrollCriterion(value,{stored=false}={}){
 requireThat(object(value)&&Object.keys(value).every(key=>['metric','op','value',...(stored?['metadata']:[])].includes(key)),'PAYROLL_CRITERION_INVALID','Используйте явный предикат metric/op/value');
 requireThat(owns(PAYROLL_CRITERION_UNITS,value.metric)&&['eq','gte','lte'].includes(value.op)&&typeof value.value==='string','PAYROLL_CRITERION_INVALID','Неизвестный показатель, оператор или формат порога');
 const amount=integer(value.value,'criterion.value');
 requireThat(value.metric==='hours'||amount>=0n,'PAYROLL_CRITERION_INVALID','Денежный порог должен быть неотрицательным');
 return{metric:value.metric,op:value.op,value:amount.toString()};
}

async function dependencies(){
 const [auth,access,operations,policies,calculator,config,store]=await Promise.all([import('../access/auth.mjs'),import('../access/access-policy.mjs'),import('../access/operation-permissions.mjs'),import('../operations/policies.mjs'),import('./payroll-yclients-calculator.mjs'),import('../config.mjs'),import('../store.mjs')]);
 return{authorizeCommand:auth.authorizeCommand,requireRecord:auth.requireRecord,requireBranch:auth.requireBranch,canAccess:access.canAccess,requireOperationPermission:operations.requireOperationPermission,createPolicyDraft:policies.createPolicyDraft,validateRule:calculator.validateYclientsPayrollRule,definitions:config.definitions,identifier:store.identifier};
}

function permission(d,actor,action){
 d.authorizeCommand(actor,'WF-41');d.authorizeCommand(actor,'WF-24');
 const handle=handles[action],readable=[handle];
 if(['assignment_save','assignment_revise','assignment_bind','adjustment_save'].includes(action))readable.push('employees','branches');
 if(action==='scheme_draft_save')readable.push('payroll_rules','payroll_criteria','payroll_scheme_rules');
 if(['assignment_save','assignment_revise','assignment_bind'].includes(action))readable.push('motivation_schemes');
 if(['assignment_revise','assignment_bind'].includes(action)){
  requireThat(actor.superuser===true,'ROLE_FORBIDDEN','Исправление исходного назначения доступно администратору миграции',403);
  d.authorizeCommand(actor,'WF-27');
 }
 for(const module of readable)requireThat(d.canAccess(actor,'readableModules',module),'ROLE_FORBIDDEN','Нет права просмотра раздела настройки',403,{module});
 if(action==='adjustment_save')d.requireOperationPermission(actor,'payroll_adjust_prior');
 else requireThat(d.canAccess(actor,'editableModules',['assignment_save','assignment_revise','assignment_bind'].includes(action)?'employee_motivation':'motivation_schemes'),'ROLE_FORBIDDEN','Нет права изменения настроек мотивации',403);
}

function declaredValues(d,handle,record){
 return Object.fromEntries(d.definitions[handle].fields.filter(field=>!publicationFields.has(field.name)&&record[field.name]!==undefined).map(field=>[field.name,structuredClone(record[field.name])]));
}
const sourceMetadata=(previous,sourceHash,extra={})=>({...(object(previous)?previous:{}),...extra,origin:'crm_draft',...(sourceHash?{derivedFromSourceHash:sourceHash}:{})});

/** WF-41 only. No publication, adjustment confirmation or economic posting. */
export function createPayrollConfigurator(provided){
 return async function configure(tx,actor,r){
  const d=provided??await dependencies(),action=r.action??r.mode,values=r.values;
  if(action==='bonus_basis_publish')return publishPayrollBonusBasis(tx,actor,r);
  requireThat(PAYROLL_CONFIGURATION_ACTIONS.includes(action),'PAYROLL_CONFIGURATION_ACTION_INVALID','Выберите сохранение черновика или назначения');
  requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
  requireThat(object(values)&&Object.keys(values).every(key=>fields[action].includes(key)),'PAYROLL_CONFIGURATION_VALUES_INVALID','Неизвестное поле или недопустимый формат настройки');
  requireThat(tx.operationId,'OPERATION_REQUIRED','Настройка сохраняется канонической бизнес-операцией',409);
  permission(d,actor,action);
  if(r.recordId!==undefined)requireThat(id(r.recordId)&&Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Для изменения укажите запись и её текущую версию');
  if(['assignment_revise','assignment_bind'].includes(action)){
   const [{revisePayrollAssignment},{verifyImportPacket},{readApiPaidEvidenceFiles},{previewCrmPayroll}]=await Promise.all([
    import('./payroll-assignment-revision.mjs'), import('../operations/operations.mjs'), import('./payroll-source-paid-files.mjs'), import('../reporting/reporting.mjs'),
   ]);
   const get=async(module,recordId)=>{
    const record=await tx.get(module,recordId);
    d.requireRecord(actor,record);
    return record;
   };
   d.requireBranch(actor,values.branchId);
   return revisePayrollAssignment(tx,actor,r,{
    authorize:record=>d.requireRecord(actor,record), get, verifyEvidence:verifyImportPacket, readSource:readApiPaidEvidenceFiles, validateRule:d.validateRule,
    preview:(transaction,operator,selection,assignmentRevision)=>previewCrmPayroll(transaction,operator,selection,{assignmentRevision,assignmentPreflight:true}),
   });
  }
  const handle=handles[action];
  await tx.lock(`payroll-configuration:${tx.networkId}`);
  await tx.lock(`reporting:${tx.networkId}`);
  if(['rule_draft_save','criterion_draft_save','scheme_draft_save'].includes(action))await tx.lock(`policy:${tx.networkId}:${handle}`);
  const visible=(module,record)=>{
   requireThat(record&&record.network_id===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к записи сети',403);d.requireRecord(actor,record);
   if(module==='employees'&&!actor.superuser&&!actor.access?.allEmployees)requireThat(record.recordID===actor.employeeId,'EMPLOYEE_FORBIDDEN','Нет доступа к сотруднику',403);
   return record;
  };
  const get=async(module,recordId)=>{requireThat(id(recordId),'INVALID_ID','Укажите существующую запись');return visible(module,await tx.get(module,recordId,{lock:true}));};
  const list=async(module,where)=>{
   const rows=await tx.list(module,{where,limit:LIMIT+1});requireThat(rows.length<=LIMIT,'PAYROLL_CONFIGURATION_SCAN_LIMIT','Область проверки превышает допустимый размер',503);
   const result=[];for(const row of rows)result.push(await get(module,row.recordID));return result;
  };
  const current=r.recordId?await get(handle,r.recordId):null;
  if(current)requireThat(current.revision===r.expectedRevision,'REVISION_CONFLICT','Настройка изменена; перечитайте текущую версию',409);
  const existing=current?declaredValues(d,handle,current):{};
  const from=(camel,snake)=>owns(values,camel)?values[camel]:existing[snake];
  const branchId=from('branchId','branch_id');
  requireThat(id(branchId),'BRANCH_REQUIRED','Укажите филиал настройки');d.requireBranch(actor,branchId);const branch=await get('branches',branchId);
  const policyKey=values.policyKey??current?.policy_key??`crm-payroll:${handle}:${tx.operationId}`;
  if(['rule_draft_save','criterion_draft_save','scheme_draft_save'].includes(action))requireThat(text(policyKey)&&(!current||policyKey===current.policy_key),'POLICY_KEY_IMMUTABLE','Семейство существующей настройки неизменяемо');
  const response=(record,createdVersion=false,extra={})=>({action,record,createdVersion,supersedesId:createdVersion?current?.recordID??null:null,published:false,payrollReady:false,...extra});
  const saveVersion=async(data)=>{
   data={...data,policy_key:policyKey,content_hash:null};
   if(!current||current.publication_state!=='draft'){
    requireThat(!current||['published','retired'].includes(current.publication_state),'PAYROLL_CONFIGURATION_STATE_INVALID','Неизвестное состояние версии');
    const record=await d.createPolicyDraft(tx,handle,{...data,effective_from:null,effective_to:null,...(current?{supersedes_id:current.recordID}:{})});return{record,createdVersion:true};
   }
   const record=await tx.update(handle,current.recordID,data,{expectedRevision:r.expectedRevision,audit:true});return{record,createdVersion:false};
  };
  if(action==='rule_draft_save'){
   const raw=from('ruleJson','rule_json');requireThat(object(raw),'PAYROLL_RULE_REQUIRED','Укажите нормализованное правило');
   const name=from('name','name');requireThat(text(name),'REQUIRED_FIELD','Укажите название правила');
   const sourceTenant=current?.source_tenant??raw.sourceTenant??`crm:${tx.networkId}:branch:${branchId}`,sourceRuleId=current?.source_rule_id??raw.sourceRuleId??`crm:${tx.operationId}`;
   requireThat((raw.sourceTenant===undefined||raw.sourceTenant===sourceTenant)&&(raw.sourceRuleId===undefined||raw.sourceRuleId===sourceRuleId),'SOURCE_IDENTITY_IMMUTABLE','Исходные ID существующего правила сохраняются');
   const ruleJson={...structuredClone(raw),sourceTenant,sourceRuleId,metadata:sourceMetadata(raw.metadata,current?.source_hash)};d.validateRule(ruleJson);
   const data={...existing,branch_id:branchId,name,rule_json:ruleJson,source_tenant:sourceTenant,source_rule_id:sourceRuleId,source_hash:current?.source_hash??hash(ruleJson)};
   const saved=await saveVersion(data);return response(saved.record,saved.createdVersion);
  }
  if(action==='criterion_draft_save'){
   const raw=from('criterionJson','criterion_json'),predicate=validatePayrollCriterion(raw,{stored:!owns(values,'criterionJson')}),name=from('name','name');requireThat(text(name),'REQUIRED_FIELD','Укажите название критерия');
   const criterionJson={...predicate,metadata:sourceMetadata(raw?.metadata,current?.source_hash,{valueUnit:PAYROLL_CRITERION_UNITS[predicate.metric]})};
   const data={...existing,branch_id:branchId,name,criterion_json:criterionJson,source_tenant:current?.source_tenant??`crm:${tx.networkId}:branch:${branchId}`,source_criterion_id:current?.source_criterion_id??`crm:${tx.operationId}`,source_hash:current?.source_hash??hash(criterionJson)};
   const saved=await saveVersion(data);return response(saved.record,saved.createdVersion,{valueUnit:PAYROLL_CRITERION_UNITS[predicate.metric]});
  }
  if(action==='scheme_draft_save'){
   const oldLinks=current?await list('payroll_scheme_rules',{scheme_id:current.recordID}):[];
   const sorted=[...oldLinks].sort((a,b)=>Number(a.sort_order)-Number(b.sort_order));
   requireThat(!oldLinks.length||new Set(oldLinks.map(row=>String(row.sort_order))).size===oldLinks.length,'PAYROLL_SCHEME_GRAPH_INVALID','Порядок существующего графа неоднозначен');
   const standardRuleId=values.standardRuleId??sorted.find(row=>row.sort_order==='0'||row.sort_order===0)?.rule_id;
   const conditionalLinks=owns(values,'conditionalLinks')?values.conditionalLinks:sorted.filter(row=>String(row.sort_order)!=='0').map(row=>({ruleId:row.rule_id,criterionId:row.criterion_id}));
   requireThat(id(standardRuleId)&&Array.isArray(conditionalLinks)&&conditionalLinks.length<LIMIT,'PAYROLL_SCHEME_GRAPH_REQUIRED','Нужны стандартное правило и явный список условных правил');
   const desired=[{ruleId:standardRuleId,criterionId:null,sortOrder:'0'}];
   for(const [index,link]of conditionalLinks.entries()){
    requireThat(object(link)&&Object.keys(link).every(key=>['ruleId','criterionId'].includes(key))&&id(link.ruleId)&&id(link.criterionId),'PAYROLL_SCHEME_GRAPH_INVALID','Условная связь должна содержать точные ID правила и критерия');
    desired.push({ruleId:link.ruleId,criterionId:link.criterionId,sortOrder:String(index+1)});
   }
   const seen=new Set();
   for(const link of desired){
    const key=`${link.ruleId}:${link.criterionId??''}`;requireThat(!seen.has(key),'PAYROLL_SCHEME_GRAPH_INVALID','Связь правила и критерия повторяется');seen.add(key);
    const rule=await get('payroll_rules',link.ruleId);requireThat(rule.branch_id===branchId&&['draft','published'].includes(rule.publication_state),'PAYROLL_SCHEME_BRANCH_MISMATCH','Правило должно принадлежать выбранному филиалу и применимой версии');d.validateRule(rule.rule_json);
    if(link.criterionId){const criterion=await get('payroll_criteria',link.criterionId);requireThat(criterion.branch_id===branchId&&['draft','published'].includes(criterion.publication_state),'PAYROLL_SCHEME_BRANCH_MISMATCH','Критерий должен принадлежать выбранному филиалу и применимой версии');validatePayrollCriterion(criterion.criterion_json,{stored:true});}
   }
   const name=from('name','name');requireThat(text(name),'REQUIRED_FIELD','Укажите название схемы');
   const rawScheme=owns(values,'rawScheme')?values.rawScheme:existing.source_scheme_json??{};requireThat(object(rawScheme),'PAYROLL_SCHEME_SOURCE_INVALID','Исходная схема должна быть объектом');
   const sourceScheme={...structuredClone(rawScheme),metadata:sourceMetadata(rawScheme.metadata,current?.source_hash),draftBranchId:branchId};
   const data={...existing,name,calculation_mode:'yclients_v1',source_tenant:current?.source_tenant??`crm:${tx.networkId}:branch:${branchId}`,source_scheme_id:current?.source_scheme_id??`crm:${tx.operationId}`,source_scheme_json:sourceScheme,source_hash:current?.source_hash??hash(sourceScheme)};
   const saved=await saveVersion(data),scheme=saved.record,links=[];
   for(const link of desired){
    const patch={scheme_id:scheme.recordID,rule_id:link.ruleId,criterion_id:link.criterionId,sort_order:link.sortOrder,branch_id:branchId};
    const old=!saved.createdVersion?oldLinks.find(row=>String(row.sort_order)===link.sortOrder):null;
    links.push(old?await tx.update('payroll_scheme_rules',old.recordID,patch,{expectedRevision:old.revision,audit:true}):await tx.create('payroll_scheme_rules',patch,{audit:true}));
   }
   if(!saved.createdVersion)for(const old of oldLinks.filter(row=>!desired.some(link=>link.sortOrder===String(row.sort_order)))){
    requireThat(current.publication_state==='draft','POLICY_IMMUTABLE','Граф опубликованной схемы неизменяем',409);
    const module=tx.module('payroll_scheme_rules');
    const retired=await tx.query(`UPDATE ${d.identifier(module.table)} SET deleted_at=now(),deleted_by=$1,revision=revision+1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL AND revision=$5 AND "values"->'network_id'->>0=$6 AND "values"->'scheme_id'->>0=$7 RETURNING id`,[actor.id,old.recordID,String(module.moduleID),String(tx.registry.namespaceID),old.revision,tx.networkId,current.recordID]);
    requireThat(retired.rowCount===1,'REVISION_CONFLICT','Связь схемы изменена; перечитайте граф',409);await tx.audit('payroll_scheme_rules',old.recordID,'retire',old,null,r.reason??'Изменён состав черновика схемы');
   }
   return response(scheme,saved.createdVersion,{graph:{standardRuleId,conditionalLinks,links}});
  }
  const employeeId=from('employeeId','employee_id');requireThat(id(employeeId)&&branch.active===true,'PAYROLL_EMPLOYEE_BRANCH_REQUIRED','Укажите существующего сотрудника и активный филиал');
  const employee=await get('employees',employeeId),memberships=await list('employee_branches',{employee_id:employeeId,branch_id:branchId});
  requireThat(memberships.some(record=>record.active===true),'PAYROLL_EMPLOYEE_BRANCH_REQUIRED','Нет активного назначения сотрудника в филиале');
  if(action==='assignment_save'){
   const schemeId=from('schemeId','scheme_id'),scheme=await get('motivation_schemes',schemeId);requireThat(scheme.publication_state==='published','SCHEME_NOT_PUBLISHED','Назначить можно только опубликованную версию схемы',409);
   if(scheme.calculation_mode==='yclients_v1'){
    requireThat(d.canAccess(actor,'readableModules','payroll_scheme_rules'),'ROLE_FORBIDDEN','Нет права просмотра графа схемы',403);
    const schemeLinks=await list('payroll_scheme_rules',{scheme_id:scheme.recordID});requireThat(schemeLinks.length&&schemeLinks.every(link=>link.branch_id===branchId),'PAYROLL_SCHEME_BRANCH_MISMATCH','Схема не относится к выбранному филиалу');
   }
   const validFrom=from('validFrom','valid_from'),validTo=owns(values,'validTo')?values.validTo:existing.valid_to??null;
   requireThat(date(validFrom)&&(validTo===null||date(validTo)&&validFrom<=validTo),'PAYROLL_ASSIGNMENT_DATES_INVALID','Укажите существующие включительные даты назначения');
   requireThat(!current||!payrollAssignmentCorrection(current),'PAYROLL_ASSIGNMENT_REVISION_REQUIRED','Для подтверждённого исходного назначения требуется отдельный пересчёт',409);
   const original=current&&importedPayrollAssignment(current);
   if(original)requireThat(employeeId===original.employee_id&&branchId===original.branch_id&&schemeId===original.scheme_id,'SOURCE_ASSIGNMENT_IDENTITY_IMMUTABLE','Закройте исходное назначение и создайте новое для другой схемы');
   const storedDates=current?.individual_parameters_json?.importedDates;
   const suppliedParameters=owns(values,'individualParameters')?values.individualParameters:original?.individual_parameters_json??existing.individual_parameters_json??{};
   requireThat(object(suppliedParameters),'PAYROLL_INDIVIDUAL_PARAMETERS_INVALID','Индивидуальные параметры задаются разрешёнными переменными');
   const {importedDates:echoedDates,...parameters}=suppliedParameters;
   requireThat(!owns(suppliedParameters,'importedDates')||storedDates&&hash(echoedDates)===hash(storedDates),'SOURCE_ASSIGNMENT_IDENTITY_IMMUTABLE','Исходные даты назначения сохраняются');
   requireThat(Object.keys(parameters).every(key=>key==='variables')&&(!owns(parameters,'variables')||object(parameters.variables)),'PAYROLL_INDIVIDUAL_PARAMETERS_INVALID','Индивидуальные параметры задаются разрешёнными переменными');
   const reserved=new Set(['base_minor','quantity_scaled','hours_scaled','shifts_scaled','visits','target_minor','target_quantity_scaled','achievement_bps','active_days','period_days']);
   for(const [key,value]of Object.entries(parameters.variables??{})){requireThat(!reserved.has(key)&&typeof value==='string','PAYROLL_INDIVIDUAL_PARAMETERS_INVALID','Системную переменную нельзя переопределить');integer(value,key);}
   if(scheme.calculation_mode==='yclients_v1')requireThat(!Object.keys(parameters.variables??{}).length,'SOURCE_INDIVIDUAL_PARAMETERS_UNSUPPORTED','Для этой схемы индивидуальные параметры не предусмотрены',409);
   const importedDates=original?{from:original.valid_from,to:original.valid_to??null}:null;
   const parameterSnapshot=importedDates?{importedDates}:structuredClone(parameters);
   await tx.lock(`payroll-assignment:${tx.networkId}:${employeeId}`);
   const peers=[...await list('employee_motivation',{employee_id:employeeId,branch_id:branchId}),...await list('employee_motivation',{employee_id:employeeId,branch_id:null})];
   requireThat(!peers.some(peer=>peer.recordID!==current?.recordID&&(!peer.branch_id||peer.branch_id===branchId)&&peer.valid_from<=(validTo??'9999-12-31')&&validFrom<=(peer.valid_to??'9999-12-31')),'MOTIVATION_ASSIGNMENT_OVERLAP','Назначения сотрудника в филиале пересекаются',409);
   const data={...existing,employee_id:employee.recordID,branch_id:branchId,scheme_id:scheme.recordID,valid_from:validFrom,valid_to:validTo,individual_parameters_json:parameterSnapshot};
   const record=current?await tx.update(handle,current.recordID,data,{expectedRevision:r.expectedRevision,audit:true}):await tx.create(handle,data,{audit:true});return response(record);
  }
  requireThat(!current||current.state==='draft'&&['bonus','penalty'].includes(current.kind),'PAYROLL_ADJUSTMENT_IMMUTABLE','Изменять можно только черновик премии или удержания',409);
  const kind=from('kind','kind'),amountMinor=from('amountMinor','amount_minor'),occurredAt=from('occurredAt','occurred_at'),reason=from('reason','reason');
  requireThat(['bonus','penalty'].includes(kind)&&typeof amountMinor==='string'&&integer(amountMinor)>0n,'PAYROLL_ADJUSTMENT_INVALID','Для премии или удержания нужна положительная сумма в копейках');
  requireThat(instant(occurredAt)&&text(reason),'PAYROLL_ADJUSTMENT_INVALID','Укажите дату и основание корректировки');
  const data={...existing,employee_id:employee.recordID,branch_id:branchId,kind,amount_minor:integer(amountMinor).toString(),occurred_at:occurredAt,reason,source_key:current?.source_key??`crm:${tx.operationId}`,source_hash:hash({employeeId,branchId,kind,amountMinor,occurredAt,reason,origin:'crm_draft'}),state:'draft'};
  const record=current?await tx.update(handle,current.recordID,data,{expectedRevision:r.expectedRevision,audit:true}):await tx.create(handle,data,{audit:true});return response(record);
 };
}

export const configurePayroll=createPayrollConfigurator();
