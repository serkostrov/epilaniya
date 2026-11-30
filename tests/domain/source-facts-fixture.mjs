import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPayrollFactsImporter, PAYROLL_FACTS_FORMAT, PAYROLL_FACTS_PROFILE} from '../../modules/domain/payroll/payroll-source-facts.mjs';
import {readYclientsPayrollPreview, payrollPreviewSettingsHash, payrollPreviewFactsHash, payrollPreviewFactHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';
import {requireRecord, requireBranch} from '../../modules/domain/access/auth.mjs';
import {DomainError} from '../../modules/domain/errors.mjs';
import {YCLIENTS_PAYROLL_ROUNDING} from '../../modules/domain/payroll/payroll-yclients-calculator.mjs';

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const row = (recordID, values) => ({recordID, revision: 1, network_id: '1', ...structuredClone(values)});
const formatFields = {
  payroll_source_snapshots: ['network_id','branch_id','source_tenant','period_from','period_to','timezone','captured_at','source_hash','source_attachment','coverage_json','status','source_format'],
  payroll_source_facts: ['network_id','snapshot_id','branch_id','employee_id','source_employee_id','work_date','fact_kind','source_key','source_json','amount_minor','quantity'],
};
function fixture() {
  const capturedAt = '2026-10-04T11:00:00.000Z', settingsCapture = '2026-10-04T10:00:00.000Z', rawBytes = 'synthetic raw source capture';
  const normalizedRule = {format:'yclients_v1',sourceTenant:'200',sourceRuleId:'300',roundingPolicy:'half_up_per_fact',roundingVersion:YCLIENTS_PAYROLL_ROUNDING,
    salary:{fixedMinor:'0',unit:'day',minimumMinor:'0',minimumUnit:'day'},services:{defaultReward:{type:'percentage',rateBps:'2500'},exceptions:[]},goods:{defaultReward:{type:'percentage',rateBps:'0'},exceptions:[]},
    deductions:Object.fromEntries(['discount','cashback','certificate','package','promotionDiscount','serviceCost','goodsCost','costBeforeDiscount','serviceVat','goodsVat'].map(key => [key,false])),
    group:{attendedReward:{type:'fixed',amountMinor:'0'},emptyReward:{type:'fixed',amountMinor:'0'},perAttendedClient:false},booking:{createdRecordMinor:'0',createdServiceReward:{type:'fixed',amountMinor:'0'},onlineAttendedServiceReward:{type:'fixed',amountMinor:'0'}},
    turnover:{rateBps:'0',basis:'synthetic',kind:'synthetic'},promotionReward:{type:'fixed',amountMinor:'0'},metadata:{unsupportedInputs:[]}};
  const data = {
    branches:[row('2',{active:true,timezone:'Europe/Moscow'})],employees:[row('7',{full_name:'Synthetic employee',status:'active'})],employee_branches:[row('8',{employee_id:'7',branch_id:'2',active:true,valid_from:'2026-01-01'})],
    external_ids:[row('11',{source_system:'yclients',source_tenant:'200',entity_kind:'branches',external_id:'200',target_module:'branches',target_record_id:'2'}),row('12',{source_system:'yclients',source_tenant:'200',entity_kind:'employees',external_id:'600',target_module:'employees',target_record_id:'7'})],
    employee_motivation:[row('40',{employee_id:'7',branch_id:'2',scheme_id:'50',valid_from:'2020-01-01',valid_to:null,individual_parameters_json:{},source_tenant:'200',source_employee_id:'600',source_assignment_key:'assignment-600-500'})],
    motivation_schemes:[row('50',{source_tenant:'200',source_scheme_id:'500',source_scheme_json:{sourceTenant:'200',sourceSchemeId:'500',standardRuleId:'300',conditionalRules:[],capturedAt:settingsCapture,originalRateVersionUnknown:true},source_hash:sha('scheme'),content_hash:sha('graph'),version:'1',publication_state:'published',calculation_mode:'yclients_v1',effective_from:settingsCapture,effective_to:null})],
    payroll_scheme_rules:[row('55',{scheme_id:'50',rule_id:'60',criterion_id:null,sort_order:'0',branch_id:'2'})],
    payroll_rules:[row('60',{source_tenant:'200',source_rule_id:'300',branch_id:'2',rule_json:normalizedRule,source_hash:sha('rule'),content_hash:sha('rule version'),version:'1',publication_state:'published',effective_from:settingsCapture,effective_to:null})],
    payroll_source_snapshots:[],payroll_source_facts:[],
  };
  const input = {sourceTenant:'200',sourceKey:'source-fact-a',employeeId:'7',workDate:'2026-10-01',kind:'service',sourceCategoryId:'category-a',sourceItemId:'item-a',attended:true,grossMinor:'10001'};
  input.evidence = {verified:true,sourceHash:sha(rawBytes),factHash:payrollPreviewFactHash(input)};
  const packet = {format:PAYROLL_FACTS_FORMAT,capturedAt,sourceHash:sha(rawBytes),sourceTenant:'200',branchId:'2',periodFrom:'2026-10-01',periodTo:'2026-10-03',timezone:'Europe/Moscow',
    coverage:{verified:true,complete:true,sourceTenant:'200',dateFrom:'2026-10-01',dateTo:'2026-10-03',bookingExtrasVerified:true,settlementsComplete:false,employeeControls:[{employeeId:'7',sourceEmployeeId:'600',totalMinor:'2500'}]},
    facts:[{sourceEmployeeId:'600',employeeId:'7',workDate:'2026-10-01',kind:'service',sourceKey:input.sourceKey,sourceJson:input,amountMinor:'10001',quantity:'1'}]};
  const actor = {id:'9',networkId:'1',employeeId:'7',branches:['2'],superuser:false,allowedActions:['WF-27'],access:{allEmployees:true,readableModules:['employees','payroll_lines','payroll_periods']}};
  const writes = [], lockKeys = [], recordLocks = [], backups = [], files = [], scans = []; let sequence = 1000;
  const definition = handle => {
    const names = formatFields[handle] ?? [...new Set(data[handle].flatMap(value => Object.keys(value).filter(key => !['recordID','revision'].includes(key))))];
    return {handle,fields:names.map(name => ({name,logical_type:name.endsWith('_json') ? 'J' : name === 'active' ? 'B' : 'S'}))};
  };
  const tx = {networkId:'1',registry:{namespaceID:'99'},operationId:'op-facts-1',data,
    module(handle) { assert.ok(data[handle],handle); return {moduleID:handle,table:`mock_${handle}`,definition:definition(handle)}; },
    async lock(key) { lockKeys.push(key); },
    async get(handle,id,{lock=false}={}) { assert.ok(data[handle],handle); if(lock)recordLocks.push({handle,id}); return structuredClone(data[handle].find(value => value.recordID === id) ?? null); },
    async list(handle,{where={},limit}) { assert.ok(data[handle],handle); scans.push({handle,where,limit}); return structuredClone(data[handle].filter(value => Object.entries(where).every(([key,v]) => value[key] === v)).slice(0,limit)); },
    async query(sql,args) {
      const handle = sql.match(/FROM "mock_([a-z_]+)"/)[1];
      const filters = [...sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g)].map(match => [match[1],args[Number(match[2])-1]]);
      const records = data[handle].filter(value => BigInt(value.recordID) > BigInt(args[3]) && filters.every(([key,v]) => value[key] === v)).sort((a,b) => BigInt(a.recordID) < BigInt(b.recordID) ? -1 : 1).slice(0,args.at(-1));
      return {rows:records.map(value => ({id:value.recordID,values:Object.fromEntries(Object.entries(value).filter(([key,v]) => !['recordID','revision'].includes(key) && v !== null && v !== undefined).map(([key,v]) => [key,[typeof v === 'object' ? JSON.stringify(v) : v]]))}))};
    },
    async create(handle,values,options) { assert.ok(['payroll_source_snapshots','payroll_source_facts'].includes(handle),'only source entities may be created'); const value=row(String(++sequence),values); data[handle].push(value); writes.push({handle,values:structuredClone(values),options}); return structuredClone(value); },
    async update() { throw new Error('source import cannot alter existing published records'); },
  };
  const request = {networkId:'1',sourceSystem:'yclients',profile:PAYROLL_FACTS_PROFILE,mappingVersion:PAYROLL_FACTS_PROFILE,mode:'preview',packet,sourceFileIds:['90','91'],checksums:{},backupReference:'synthetic-verified-backup'};
  let ownedPacketBytes;
  const refresh = () => {
    packet.coverage.settingsHash = payrollPreviewSettingsHash({assignments:data.employee_motivation,schemes:data.motivation_schemes,links:data.payroll_scheme_rules,rules:data.payroll_rules});
    for(const fact of packet.facts) fact.sourceJson.evidence.factHash = payrollPreviewFactHash(fact.sourceJson);
    packet.coverage.factsHash = payrollPreviewFactsHash(packet.facts.map(fact => ({network_id:'1',branch_id:packet.branchId,employee_id:fact.employeeId,source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,source_json:fact.sourceJson,amount_minor:fact.amountMinor,quantity:fact.quantity})));
    ownedPacketBytes = JSON.stringify(packet); request.checksums = {90:sha(ownedPacketBytes),91:sha(rawBytes)};
  };
  const dependencies = {requireRecord,requireBranch,preview:readYclientsPayrollPreview,
    async verifyPacket(_tx,who,r,{packet:bound,privateImportRequired}) { assert.equal(privateImportRequired,true,'payroll facts require protected source attachments'); files.push(who.id); assert.equal(JSON.stringify(bound),ownedPacketBytes,'exact owned JSON packet'); assert.equal(r.checksums['90'],sha(ownedPacketBytes),'packet checksum'); assert.equal(r.checksums['91'],sha(rawBytes),'raw checksum'); return {files:r.sourceFileIds.map(id => ({id,sha256:r.checksums[id]})),packetHash:sha(ownedPacketBytes)}; },
    async verifyBackup(reference) { backups.push(reference); assert.equal(reference,'synthetic-verified-backup'); },
  };
  refresh(); const importer=createPayrollFactsImporter(dependencies);
  const preview = () => importer(tx,actor,request);
  const apply = async previewHash => importer(tx,actor,{...request,mode:'apply',confirm:true,previewHash:previewHash ?? (await preview()).previewHash});
  const atomicApply = async previewHash => {
    const before=structuredClone(data), writeCount=writes.length;
    try{return await apply(previewHash);}catch(error){for(const [key,values] of Object.entries(before))data[key]=values;writes.splice(writeCount);throw error;}
  };
  return {data,tx,actor,packet,request,writes,recordLocks,lockKeys,backups,files,scans,dependencies,refresh,preview,apply,atomicApply};
}

export {fixture,sha,row};
