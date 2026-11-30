import {requireThat} from '../errors.mjs';
import {requireMinuteStart,usesConfiguredBookingWindow} from './booking-time.mjs';
import {filterRecords,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireVisitLead} from './visit-lead.mjs';
import {validateVisitCategoryIds} from './visit-categories.mjs';
import {refreshMetrics} from '../crm/clients.mjs';
import {safeVisitAutomationChanged} from '../crm/lead-automation-owners.mjs';
import {editVisitItems} from './visit-items-edit.mjs';

const fields={clientId:'client_id',employeeId:'employee_id',leadId:'lead_id',startsAt:'starts_at',endsAt:'ends_at',note:'note',categoryIds:'category_ids'};
const instant=value=>{
 requireThat(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value)),'INVALID_VISIT_TIME','Укажите корректное время записи',422);
 const wall=value.slice(0,19),parsed=Date.parse(wall+'Z');
 requireThat(Number(wall.slice(0,4))>0&&Number.isFinite(parsed)&&new Date(parsed).toISOString().slice(0,19)===wall,'INVALID_VISIT_TIME','Укажите корректное время записи',422);
 return new Date(value).toISOString();
};
const visible=(actor,module,record)=>{requireRecord(actor,record);requireThat(filterRecords(actor,module,[record]).length===1,'ROLE_FORBIDDEN','Нет доступа к записи',403);return record;};

/** One operator save, one transaction and one visit revision for fields and services. */
export async function saveVisitForm(tx,actor,r,deps) {
 requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Обновите запись перед изменением',409);
 requireThat(typeof r.reason==='string'&&r.reason.trim()&&r.reason.length<=1000,'REASON_REQUIRED','Не удалось определить действие записи',422);
 requireThat(r.patch&&typeof r.patch==='object'&&!Array.isArray(r.patch)&&Object.keys(r.patch).every(key=>Object.hasOwn(fields,key)),'INVALID_VISIT_PATCH','Укажите поля записи',422);
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const before=visible(actor,'visits',await tx.get('visits',r.visitId));requireBranch(actor,before.branch_id);
 requireThat(before.revision===r.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 const patch={};
 for(const [name,value] of Object.entries(r.patch)){
  if(['clientId','employeeId','leadId'].includes(name))requireThat(typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value),'INVALID_ID','Выберите клиента и сотрудника',422);
  if(name==='startsAt'||name==='endsAt')patch[fields[name]]=instant(value);
  else if(name==='note'){requireThat(typeof value==='string'&&value.length<=10000,'INVALID_NOTE','Комментарий слишком длинный',422);patch.note=value;}
  else if(name==='categoryIds')patch.category_ids=await validateVisitCategoryIds(tx,actor,before,value);
  else patch[fields[name]]=value;
 }
 const next={...before,...patch};
 requireThat(next.client_id&&next.employee_id&&next.starts_at,'VISIT_DETAILS_REQUIRED','Выберите клиента, сотрудника и начало записи',422);
 if(next.starts_at!==before.starts_at&&!usesConfiguredBookingWindow(before))requireMinuteStart(next.starts_at);
 for(const clientId of [...new Set([before.client_id,next.client_id].filter(Boolean))].sort())await tx.lock(`client:${tx.networkId}:${clientId}`);
 const client=visible(actor,'clients',await tx.get('clients',next.client_id));
 requireThat(client.active!==false&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент недоступен',422);
 const employee=visible(actor,'employees',await tx.get('employees',next.employee_id));
 requireThat(employee.status==='active','EMPLOYEE_INACTIVE','Сотрудник не работает',422);
 if(Object.hasOwn(patch,'lead_id'))requireThat(!before.lead_id||before.lead_id===next.lead_id,'VISIT_LEAD_IMMUTABLE','У записи уже есть другая заявка',409);
 if(Object.hasOwn(patch,'lead_id')||Object.hasOwn(patch,'client_id'))await requireVisitLead(tx,actor,next,{requireRead:Object.hasOwn(patch,'lead_id')});
 const saved=await editVisitItems(tx,actor,r,{...deps,visitOverride:next,extraVisitPatch:patch,formSave:true});
 for(const clientId of new Set([before.client_id,saved.visit.client_id].filter(Boolean)))await refreshMetrics(tx,actor,{clientId});
 await tx.audit('visits',before.recordID,'correct',before,saved.visit,r.reason.trim());
 const automation=await safeVisitAutomationChanged(tx,actor,saved.visit,'edit',{before});
 return{...saved,automation};
}
