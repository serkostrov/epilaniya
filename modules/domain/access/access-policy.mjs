import {blueprint, definitions} from '../config.mjs';
import {requireThat} from '../errors.mjs';

export const NAMESPACE_LABEL='epilaniya-namespace';
export const ACCESS_LABEL='epilaniya-access';
export const PROTECTED_HANDLES=new Set(['epilaniya-system','epilaniya-integration','epilaniya-online-booking','epilaniya-migration-operator']);
export const OPERATION_LABELS={personal_discount:'Изменять персональную скидку',adjust_client_bonuses:'Выдавать бонусные карты, начислять и списывать бонусы',manual_price:'Изменять цену продажи вручную',manual_duration:'Изменять длительность записи',work_interval:'Настраивать рабочие интервалы',payroll_adjust_prior:'Корректировать начисления прошлого периода',payroll_attendance:'Вносить фактический табель',payroll_approve_attendance:'Подтверждать табель',payroll_create_period:'Создавать зарплатный период',payroll_payout:'Выплачивать зарплату',manage_access:'Управлять ролями и назначениями',manage_employee_services:'Назначать услуги сотрудникам',manage_employee_profiles:'Изменять профили и филиалы сотрудников'};
export const emptyAccess=()=>({readableModules:[],editableModules:[],operations:[],allBranches:false,ownEmployeeOnly:false,allEmployees:false});
export const editableModule=handle=>['config','crud'].includes(definitions[handle]?.write_mode)&&!['employees','employee_branches'].includes(handle);
export const accessCatalog=()=>({actions:blueprint.workflows.map(w=>({code:w.code,label:w.title,group:definitions[w.modules?.[0]]?.group??'Бизнес-действия'})),modules:blueprint.module_definitions.map(m=>({handle:m.handle,label:m.label,editable:editableModule(m.handle)})),operations:Object.entries(OPERATION_LABELS).map(([key,label])=>({key,label}))});
export function validateAccess(value){
 requireThat(value&&typeof value==='object'&&!Array.isArray(value),'INVALID_ACCESS','Укажите разрешения роли');
 const output=emptyAccess();
 for(const key of ['readableModules','editableModules','operations']){
  requireThat(Array.isArray(value[key])&&value[key].length<=500&&value[key].every(item=>typeof item==='string'),'INVALID_ACCESS','Неверный список разрешений',422,{field:key});
  output[key]=[...new Set(value[key])].sort();
 }
 requireThat(output.readableModules.every(handle=>definitions[handle])&&output.editableModules.every(editableModule)&&output.operations.every(key=>OPERATION_LABELS[key]),'INVALID_ACCESS','Неизвестное или недоступное разрешение');
 requireThat(output.editableModules.every(handle=>output.readableModules.includes(handle)),'ACCESS_READ_REQUIRED','Для изменения раздела включите его просмотр');
 for(const key of ['allBranches','ownEmployeeOnly','allEmployees']){requireThat(typeof value[key]==='boolean','INVALID_ACCESS','Неверная область доступа');output[key]=value[key];}
 requireThat(!(output.ownEmployeeOnly&&output.allEmployees),'INVALID_ACCESS','Выберите доступ к своему табелю или ко всем сотрудникам');
 return output;
}
export function decodeAccess(raw){try{return validateAccess(typeof raw==='string'?JSON.parse(raw):raw);}catch{return emptyAccess();}}
export function mergeAccess(policies){
 const result=emptyAccess();
 for(const policy of policies){for(const key of ['readableModules','editableModules','operations'])result[key].push(...policy[key]);for(const key of ['allBranches','ownEmployeeOnly','allEmployees'])result[key] ||= policy[key];}
 for(const key of ['readableModules','editableModules','operations'])result[key]=[...new Set(result[key])].sort();
 return result;
}
export const canAccess=(actor,key,value)=>actor.superuser||actor.access?.[key]?.includes(value)===true;
export const allBranches=actor=>actor.superuser||actor.access?.allBranches===true;

export async function nativeRoles(tx){
 const rows=(await tx.query(`SELECT r.id::text AS "roleID",r.handle,r.name,r.meta,r.updated_at,r.created_at,r.archived_at,r.deleted_at,
  (SELECT l.value->>'value' FROM labels l WHERE l.kind='role' AND l.rel_resource=r.id AND l.name=$1) AS namespace,
  (SELECT l.value->>'value' FROM labels l WHERE l.kind='role' AND l.rel_resource=r.id AND l.name=$2) AS access
  FROM roles r WHERE r.deleted_at IS NULL ORDER BY r.name,r.id`,[NAMESPACE_LABEL,ACCESS_LABEL])).rows;
 return rows.filter(role=>role.namespace===String(tx.registry.namespaceID));
}
