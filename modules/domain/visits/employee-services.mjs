import {authorizeCommand,filterRecords,localDateInZone,readPolicy,requireBranch,requireRecord} from '../access/auth.mjs';
import {decode,digest,identifier} from '../store.mjs';
import {requireThat} from '../errors.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {readRecord} from '../read-query.mjs';

export const employeeServicesLock=(networkId,employeeId)=>`employee-services:${networkId}:${employeeId}`;
const MAX_ROWS=10000;
const sorted=rows=>rows.toSorted((a,b)=>a.recordID.localeCompare(b.recordID));
const revisions=rows=>sorted(rows).map(row=>[row.recordID,row.revision]);
async function complete(tx,handle,where,lock=false){
 const rows=await tx.list(handle,{where,limit:MAX_ROWS+1});
 requireThat(rows.length<=MAX_ROWS,'EMPLOYEE_SERVICES_LIMIT','Слишком большой каталог назначений',422);
 if(!lock)return rows;
 if(!rows.length)return rows;
 const module=tx.module(handle);
 const current=(await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND id=ANY($4::bigint[]) ORDER BY id FOR UPDATE`,[String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,rows.map(row=>row.recordID)])).rows.map(row=>decode(handle,row));
 return current.filter(row=>Object.entries(where).every(([key,value])=>String(row[key])===String(value)));
}
function visible(actor,handle,rows){
 const output=filterRecords(actor,handle,rows);
 requireThat(output.length===rows.length,'ROLE_FORBIDDEN','Нет доступа к назначениям сотрудника',403);
 return output;
}
export function parseEmployeeServicesQuery(params){
 const keys=[...params.keys()];
 requireThat(keys.length===2&&new Set(keys).size===2&&keys.every(key=>['networkId','branchId'].includes(key)),'INVALID_QUERY','Укажите сеть и филиал',422);
 const networkId=params.get('networkId'),branchId=params.get('branchId');
 requireThat([networkId,branchId].every(id=>/^[1-9]\d{0,18}$/.test(id??'')),'INVALID_QUERY','Укажите сеть и филиал',422);
 return{networkId,branchId};
}
export async function authorizeEmployeeServicesReplay(tx,actor,{employeeId,branchId}){
 authorizeCommand(actor,'WF-29');requireOperationPermission(actor,'manage_employee_services');
 // A stored rejection is still a known outcome when the target's assignment or
 // catalog changed. Recheck visibility/permissions, not the original validation.
 for(const handle of ['employees','branches','employee_branches','employee_services','services','service_offers'])readPolicy(actor,handle);
 requireBranch(actor,branchId);
 const employee=await readRecord(tx,actor,'employees',employeeId),branch=await tx.get('branches',branchId);
 requireRecord(actor,employee);visible(actor,'employees',[employee]);visible(actor,'branches',[branch]);
}
export async function employeeServicesContext(tx,actor,{employeeId,branchId},{instant=new Date(),lock=false}={}){
 for(const handle of ['employees','branches','employee_branches','employee_services','services','service_offers'])readPolicy(actor,handle);
 requireBranch(actor,branchId);
 const visibleEmployee=await readRecord(tx,actor,'employees',employeeId);
 const employee=lock?await tx.get('employees',employeeId,{lock:true}):visibleEmployee,branch=await tx.get('branches',branchId,{lock});
 requireRecord(actor,employee);visible(actor,'employees',[employee]);visible(actor,'branches',[branch]);
 requireThat(employee.status==='active'&&branch.active===true,'EMPLOYEE_SERVICES_INACTIVE','Сотрудник или филиал отключён',409);
 const today=localDateInZone(branch.timezone,instant);
 const memberships=visible(actor,'employee_branches',await complete(tx,'employee_branches',{employee_id:employeeId,branch_id:branchId},lock));
 requireThat(memberships.some(row=>row.active===true&&row.valid_from<=today&&(!row.valid_to||row.valid_to>=today)),'EMPLOYEE_BRANCH_REQUIRED','Сначала назначьте сотруднику этот филиал',409);
 const assignments=visible(actor,'employee_services',await complete(tx,'employee_services',{employee_id:employeeId,branch_id:branchId},lock));
 const offers=visible(actor,'service_offers',await complete(tx,'service_offers',{branch_id:branchId,active:'true'},lock));
 const serviceIds=[...new Set([...offers.map(row=>row.service_id),...assignments.filter(row=>row.active===true).map(row=>row.service_id)])].sort();
 const module=tx.module('services');
 const serviceRows=serviceIds.length?(await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND id=ANY($4::bigint[]) ORDER BY id${lock?' FOR UPDATE':''}`,[String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,serviceIds])).rows.map(row=>decode('services',row)):[];
 for(const row of serviceRows)requireRecord(actor,row);
 const services=visible(actor,'services',serviceRows),byService=new Map(services.map(row=>[row.recordID,row])),byOffer=new Map();
 for(const offer of offers){requireThat(!byOffer.has(offer.service_id),'DUPLICATE_SERVICE_OFFER','У услуги несколько предложений в филиале',409);byOffer.set(offer.service_id,offer);}
 const byAssignment=new Map();
 for(const assignment of assignments){requireThat(!byAssignment.has(assignment.service_id),'DUPLICATE_SERVICE_ASSIGNMENT','У сотрудника повторяются назначения услуги',409);byAssignment.set(assignment.service_id,assignment);}
 const catalog=services.filter(service=>service.active===true&&byOffer.has(service.recordID)).map(service=>{
  const offer=byOffer.get(service.recordID);
  return{serviceId:service.recordID,name:service.name,category:service.category??'',durationMinutes:offer.duration_minutes??service.duration_minutes,priceMinor:offer.price_minor??service.base_price_minor,assigned:byAssignment.get(service.recordID)?.active===true};
 }).toSorted((a,b)=>a.name.localeCompare(b.name,'ru')||a.serviceId.localeCompare(b.serviceId));
 const eligible=new Set(catalog.map(service=>service.serviceId));
 const unavailableAssignments=assignments.filter(row=>row.active===true&&!eligible.has(row.service_id)).map(row=>({assignmentId:row.recordID,serviceId:row.service_id,name:byService.get(row.service_id)?.name??null,revision:row.revision,reason:'unavailable'}));
 const version=digest({networkId:tx.networkId,employee:[employee.recordID,employee.revision],branch:[branch.recordID,branch.revision],today,memberships:revisions(memberships),assignments:revisions(assignments),offers:revisions(offers),services:revisions(services)});
 return{public:{networkId:tx.networkId,employeeId,branchId,version,services:catalog,unavailableAssignments},assignments,eligible};
}
export async function saveEmployeeServices(tx,actor,r){
 authorizeCommand(actor,'WF-29');requireOperationPermission(actor,'manage_employee_services');
 requireThat(Object.keys(r).every(key=>['networkId','mode','employeeId','branchId','expectedVersion','serviceIds'].includes(key)),'INVALID_REQUEST','Назначения услуг сохраняются отдельно от профиля и филиалов');
 requireThat(/^[1-9]\d{0,18}$/.test(r.employeeId??'')&&/^[1-9]\d{0,18}$/.test(r.branchId??''),'EMPLOYEE_BRANCH_REQUIRED','Укажите сотрудника и филиал');
 requireThat(typeof r.expectedVersion==='string'&&/^[a-f0-9]{64}$/.test(r.expectedVersion),'VERSION_REQUIRED','Обновите назначения перед сохранением');
 requireThat(Array.isArray(r.serviceIds)&&r.serviceIds.length<=MAX_ROWS&&r.serviceIds.every(id=>typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id))&&new Set(r.serviceIds).size===r.serviceIds.length,'INVALID_SERVICES','Передайте полный набор уникальных услуг');
 await tx.lock(employeeServicesLock(tx.networkId,r.employeeId));
 const {public:snapshot,assignments,eligible}=await employeeServicesContext(tx,actor,r,{lock:true});
 requireThat(snapshot.version===r.expectedVersion,'EMPLOYEE_SERVICES_CHANGED','Назначения или каталог изменились. Обновите список и подтвердите выбор заново.',409);
 requireThat(r.serviceIds.every(id=>eligible.has(id)),'EMPLOYEE_SERVICE_UNAVAILABLE','Выбранная услуга недоступна в филиале',409);
 const selected=new Set(r.serviceIds),byService=new Map(assignments.map(row=>[row.service_id,row]));let added=0,removed=0;
 for(const id of [...eligible].sort()){
  const row=byService.get(id),wanted=selected.has(id);
  if(wanted&&row?.active!==true){if(row)await tx.update('employee_services',row.recordID,{active:true},{expectedRevision:row.revision,audit:true});else await tx.create('employee_services',{employee_id:r.employeeId,branch_id:r.branchId,service_id:id,active:true},{audit:true});added++;}
  if(!wanted&&row?.active===true){await tx.update('employee_services',row.recordID,{active:false},{expectedRevision:row.revision,audit:true});removed++;}
 }
 const next=await employeeServicesContext(tx,actor,r);
 return{employeeId:r.employeeId,branchId:r.branchId,assignedServiceIds:[...selected].sort(),added,removed,version:next.public.version};
}
