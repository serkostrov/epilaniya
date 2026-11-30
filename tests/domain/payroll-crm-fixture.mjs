import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildCrmYclientsPayroll} from '../../modules/domain/payroll/payroll-crm-facts.mjs';
import {createPayrollSettingsImporter,PAYROLL_SETTINGS_FORMAT,PAYROLL_SETTINGS_PROFILE} from '../../modules/domain/payroll/payroll-source-settings.mjs';
import {normalizeCapturedRule,validateYclientsPayrollRule,YCLIENTS_PAYROLL_ROUNDING} from '../../modules/domain/payroll/payroll-yclients-calculator.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
export const row=(recordID,values)=>({recordID,network_id:'1',revision:1,...structuredClone(values)});
export const rawRule=()=>({...normalizeCapturedRule(['200','300','Synthetic',['0','В день','0','В день','0','synthetic','synthetic'],['10','5','0'],'00000000000',[],[]],{verified:true,createdRecordMinor:'0'}),roundingPolicy:'half_up_per_fact',roundingVersion:YCLIENTS_PAYROLL_ROUNDING});

// Build the settings proof through the real importer, independently of the adapter.
export async function fixture(change=()=>{}){
 const ruleJson=rawRule();change(ruleJson);
 const data={branches:[row('20',{active:true,timezone:'Europe/Moscow'})],employees:[row('30',{status:'active'})],employee_branches:[row('31',{employee_id:'30',branch_id:'20',active:true,valid_from:'2026-01-01'})],
  external_ids:[row('41',{source_system:'yclients',source_tenant:'200',entity_kind:'branches',external_id:'200',target_module:'branches',target_record_id:'20'}),row('42',{source_system:'yclients',source_tenant:'200',entity_kind:'employees',external_id:'600',target_module:'employees',target_record_id:'30'})],
  payroll_rules:[],payroll_criteria:[],payroll_scheme_rules:[],motivation_schemes:[],employee_motivation:[],import_runs:[],visits:[],visit_items:[],service_deliveries:[],services:[],service_offers:[],retail_items:[],sales:[],sale_items:[],refunds:[],refund_items:[],attendance_records:[],work_intervals:[],money_movements:[],product_movements:[],client_product_units:[],client_products:[]};
 let seq=1000;
 const tx={networkId:'1',actorId:'10',operationId:'99',async lock(){},async list(handle,{where={}}={}){return structuredClone(data[handle].filter(record=>Object.entries(where).every(([key,value])=>record[key]===value)));},async get(handle,id){return structuredClone(data[handle].find(record=>record.recordID===id)??null);},async create(handle,values){const record=row(String(++seq),values);data[handle].push(record);return structuredClone(record);},async update(handle,id,values){const record=data[handle].find(record=>record.recordID===id);Object.assign(record,structuredClone(values));record.revision++;return structuredClone(record);}};
 const packet={format:PAYROLL_SETTINGS_FORMAT,sourceSystem:'yclients',capturedAt:'2026-10-01T00:00:00.000Z',sourceHash:sha('synthetic packet'),branches:[{sourceTenant:'200',branchId:'20'}],rules:[{sourceTenant:'200',sourceRuleId:'300',name:'Synthetic standard',ruleJson,sourceHash:sha('synthetic rule')}],criteria:[],schemes:[{sourceTenant:'200',sourceSchemeId:'500',name:'Synthetic scheme',schemeType:'synthetic',standardRuleId:'300',conditionalRules:[]}],assignments:[{sourceTenant:'200',sourceSchemeId:'500',sourceEmployeeId:'600',employeeId:'30',validFrom:'2026-01-01',sourceAssignmentKey:'600-500'}]};
 const importer=createPayrollSettingsImporter({validateRule:validateYclientsPayrollRule,async verifyPacket(){return{};},async verifyBackup(){},requireRecord(){},requireBranch(){}}),actor={id:'10',networkId:'1',allowedActions:['WF-27'],access:{allEmployees:true},branches:['20']};
 const request={networkId:'1',profile:PAYROLL_SETTINGS_PROFILE,sourceSystem:'yclients',sourceFileIds:['90'],checksums:{90:sha('synthetic file')},packet,backupReference:'synthetic-only',mode:'preview'};
 const preview=await importer(tx,actor,request);assert.equal(preview.ready,true,JSON.stringify(preview.issues));await importer(tx,actor,{...request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const options={assignment:data.employee_motivation[0],scheme:data.motivation_schemes[0],from:'2026-10-02',to:'2026-10-15',timezone:'Europe/Moscow'};
 const alias=(handle,id,source)=>data.external_ids.push(row(String(++seq),{source_system:'yclients',source_tenant:'200',entity_kind:handle,external_id:source,target_module:handle,target_record_id:id}));
 const service=(id='100',quantity='1',price='10000',date='2026-10-05T10:00:00Z')=>{
  const visitId=`v${id}`,itemId=`vi${id}`;
  if(!data.services.length){data.services.push(row('70',{name:'Synthetic service',category:'Untrusted label'}));alias('services','70','700');}
  data.visits.push(row(visitId,{employee_id:'30',branch_id:'20',client_id:'50',starts_at:date}));data.visit_items.push(row(itemId,{visit_id:visitId,service_id:'70',quantity,base_unit_price_minor:price,discount_bps:'0',final_amount_minor:String(BigInt(price)*BigInt(quantity))}));
  data.service_deliveries.push(row(id,{visit_id:visitId,visit_item_id:itemId,client_id:'50',branch_id:'20',employee_id:'30',service_id:'70',quantity,occurred_at:'2026-10-12T10:00:00Z'}));return data.service_deliveries.at(-1);
 };
 const goods=(quantity='1',price='10000')=>{
  data.retail_items.push(row('80',{name:'Synthetic goods',price_minor:price}));alias('retail_items','80','800');data.sales.push(row('81',{state:'posted',seller_id:'30',branch_id:'20',client_id:'50',sold_at:'2026-10-06T10:00:00Z'}));
  data.sale_items.push(row('82',{sale_id:'81',kind:'retail',retail_item_id:'80',quantity,base_unit_price_minor:price,discount_bps:'0',discount_minor:'0',final_amount_minor:String(BigInt(price)*BigInt(quantity))}));
 };
 return{data,options,service,goods,alias,packet,request,actor,tx,calculate:()=>buildCrmYclientsPayroll(data,options)};
}
