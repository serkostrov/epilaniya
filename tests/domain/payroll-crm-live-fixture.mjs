import {randomUUID} from 'node:crypto';
import {createPayrollSettingsImporter,PAYROLL_SETTINGS_FORMAT,PAYROLL_SETTINGS_PROFILE} from '../../modules/domain/payroll/payroll-source-settings.mjs';
import {rawRule} from './payroll-crm-fixture.mjs';
import {digest} from '../../modules/domain/store.mjs';
import {bookingHandlers} from '../../modules/domain/visits/booking.mjs';
import {financeHandlers} from '../../modules/domain/finance/finance.mjs';
import {validateYclientsPayrollRule} from '../../modules/domain/payroll/payroll-yclients-calculator.mjs';
import {requireRecord,requireBranch} from '../../modules/domain/access/auth.mjs';

/** Synthetic TEST configuration. Business facts below use the actual domain handlers.
 * Source attachment/backup transport is deliberately outside this fixture's scope. */
export async function setupPayrollCrm(tx, fixture) {
  const network=await tx.get('networks',fixture.networkId);
  if(!String(network.code).startsWith('TEST_'))throw Error('Synthetic TEST network required');
  const suffix=randomUUID().slice(0,8),template=await tx.get('employees',fixture.employeeId);
  const operation=await tx.create('business_operations',{command_code:'WF-27',idempotency_key:`test-payroll-${suffix}`,request_hash:digest({suffix}),actor_id:fixture.adminId,branch_scope_json:[fixture.branchA],state:'running',policy_versions_json:{},accepted_at:new Date().toISOString(),correlation_id:`test-payroll-${suffix}`});
  tx.operationId=operation.recordID;
  const employee=await tx.create('employees',{full_name:`TEST зарплата ${suffix}`,position_id:template.position_id,status:'active',hired_on:'2026-01-01'});
  await tx.create('employee_branches',{employee_id:employee.recordID,branch_id:fixture.branchA,valid_from:'2026-01-01',active:true,can_receive_visits:true});
  const client=await tx.create('clients',{full_name:`TEST зарплата ${suffix}`,active:true,first_source_id:fixture.channelId,personal_discount_bps:'0'});
  const service=await tx.create('services',{code:`TEST_PAY_${suffix}`,name:`TEST услуга ${suffix}`,base_price_minor:'10000',duration_minutes:'30',requires_resource:false,is_promotion:false,for_new_clients:false,active:true});
  await tx.create('service_offers',{service_id:service.recordID,branch_id:fixture.branchA,price_minor:'10000',duration_minutes:'30',active:true,online_available:false});
  await tx.create('employee_services',{employee_id:employee.recordID,branch_id:fixture.branchA,service_id:service.recordID,active:true});
  const retail=await tx.create('retail_items',{code:`TEST_PAY_GOODS_${suffix}`,name:`TEST товар ${suffix}`,price_minor:'10000',branch_ids:[fixture.branchA],active:true});
  const tenant=employee.recordID,alias=async(handle,id,source)=>tx.create('external_ids',{source_system:'yclients',source_tenant:tenant,entity_kind:handle,external_id:source,target_module:handle,target_record_id:id});
  await alias('branches',fixture.branchA,tenant);await alias('employees',employee.recordID,'600');await alias('services',service.recordID,'700');await alias('retail_items',retail.recordID,'800');
  const actor={id:fixture.adminId,networkId:fixture.networkId,superuser:true,roles:[],branches:[fixture.branchA],allowedActions:['WF-27']};
  const ruleJson={...rawRule(),sourceTenant:tenant};
  const packet={format:PAYROLL_SETTINGS_FORMAT,sourceSystem:'yclients',capturedAt:'2026-10-01T00:00:00.000Z',sourceHash:digest({synthetic:suffix}),
    branches:[{sourceTenant:tenant,branchId:fixture.branchA}],rules:[{sourceTenant:tenant,sourceRuleId:'300',name:`TEST правило ${suffix}`,ruleJson,sourceHash:digest(ruleJson)}],criteria:[],
    schemes:[{sourceTenant:tenant,sourceSchemeId:'500',name:`TEST схема ${suffix}`,schemeType:'synthetic',standardRuleId:'300',conditionalRules:[]}],
    assignments:[{sourceTenant:tenant,sourceSchemeId:'500',sourceEmployeeId:'600',employeeId:employee.recordID,validFrom:'2026-01-01',sourceAssignmentKey:'600-500'}]};
  const importer=createPayrollSettingsImporter({validateRule:validateYclientsPayrollRule,requireRecord,requireBranch,async verifyPacket(){return{packetHash:digest(packet),files:[]};},async verifyBackup(){}});
  const request={networkId:fixture.networkId,profile:PAYROLL_SETTINGS_PROFILE,sourceSystem:'yclients',sourceFileIds:['90'],checksums:{90:digest(packet)},packet,backupReference:'synthetic-test-fixture',mode:'preview'};
  const preview=await importer(tx,actor,request);
  if(!preview.ready)throw Error(JSON.stringify(preview.issues));
  await importer(tx,actor,{...request,mode:'apply',confirm:true,previewHash:preview.previewHash});
  const start=Math.ceil((Date.now()+1800000)/1800000)*1800000,startsAt=new Date(start).toISOString(),soldAt=new Date(Date.now()-86400000).toISOString();
  const timezone=(await tx.get('branches',fixture.branchA)).timezone;
  const local=at=>new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
  const serviceDay=local(startsAt),goodsDay=local(soldAt);
  await bookingHandlers['WF-04'](tx,actor,{mode:'work_interval',branchId:fixture.branchA,employeeId:employee.recordID,kind:'work',startsAt:new Date(start-3600000).toISOString(),endsAt:new Date(start+3600000).toISOString()});
  const booked=await bookingHandlers['WF-04'](tx,actor,{branchId:fixture.branchA,clientId:client.recordID,employeeId:employee.recordID,startsAt,sourceId:fixture.channelId,items:[{serviceId:service.recordID}],policyId:fixture.bookingPolicyId});
  await bookingHandlers['WF-06'](tx,actor,{visitId:booked.visit.recordID,stateId:fixture.states.confirmed});
  await bookingHandlers['WF-06'](tx,actor,{visitId:booked.visit.recordID,stateId:fixture.states.completed});
  // WF-06 precedes the sale: the immutable delivery has no sale_item_id.
  // WF-08 links the existing visit item and posts the actual full payment.
  await financeHandlers['WF-08'](tx,actor,{number:`TEST-PAY-SERVICE-${suffix}`,branchId:fixture.branchA,clientId:client.recordID,sellerId:employee.recordID,sourceId:fixture.channelId,
    visitId:booked.visit.recordID,salesPolicyId:fixture.salesPolicyId,accountingPolicyId:fixture.accountingPolicyId,
    items:[{kind:'service',serviceId:service.recordID,visitItemId:booked.items[0].recordID}],
    payment:{cashAccountId:fixture.accountA,categoryId:fixture.incomeCategoryId,policyId:fixture.salesPolicyId,amountMinor:'10000'}});
  const sold=await financeHandlers['WF-08'](tx,actor,{number:`TEST-PAY-${suffix}`,branchId:fixture.branchA,clientId:client.recordID,sellerId:employee.recordID,sourceId:fixture.channelId,
    soldAt,salesPolicyId:fixture.salesPolicyId,accountingPolicyId:fixture.accountingPolicyId,items:[{kind:'retail',retailItemId:retail.recordID,quantity:'1'}]});
  return{actor,employee,client,service,retail,serviceDay,goodsDay,visit:booked.visit,sale:sold.sale,request:{mode:'calculate',networkId:fixture.networkId,periodFrom:goodsDay,periodTo:serviceDay,branchIds:[fixture.branchA],employeeIds:[employee.recordID]}};
}
