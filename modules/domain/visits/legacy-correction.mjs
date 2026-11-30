import {requireThat} from '../errors.mjs';

const fields=new Set(['startsAtLocal','clientName','employeeName','status','serviceNames','note','clientId']);
const limits={clientName:240,employeeName:240,status:240,note:4000};

function validLocalTime(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value))return false;
 const date=new Date(`${value}Z`);
 return Number(value.slice(0,4))>0&&Number.isFinite(date.getTime())&&date.toISOString().slice(0,19)===value;
}

export function normalizeLegacyCorrection(current,patch){
 requireThat(current&&typeof current==='object'&&!Array.isArray(current),'INVALID_CORRECTION','Сохранённая корректировка недопустима',500);
 requireThat(patch&&typeof patch==='object'&&!Array.isArray(patch)&&Object.keys(patch).length>0,'INVALID_CORRECTION_PATCH','Укажите изменяемые поля',422);
 const corrected={...current};
 for(const [key,value] of Object.entries(patch)){
  requireThat(fields.has(key),'INVALID_CORRECTION_FIELD','Поле не разрешено для корректировки',422,{field:key});
  if(value===null){delete corrected[key];continue;}
  if(key==='startsAtLocal')requireThat(validLocalTime(value),'INVALID_LOCAL_TIME','Укажите местное время ISO с секундами без часового пояса',422);
  else if(key==='clientId')requireThat(typeof value==='string'&&/^\d{1,20}$/.test(value)&&BigInt(value)>0n&&BigInt(value)<=9223372036854775807n,'INVALID_CLIENT','Укажите клиента',422);
  else if(key==='serviceNames')requireThat(Array.isArray(value)&&value.length<=50&&value.every(name=>typeof name==='string'&&name.trim().length>0&&name.length<=240),'INVALID_SERVICE_NAMES','Укажите не более 50 названий услуг',422);
  else requireThat(typeof value==='string'&&value.length<=limits[key]&&(key==='note'||value.trim().length>0),'INVALID_CORRECTION_VALUE','Недопустимое значение корректировки',422,{field:key});
  corrected[key]=key==='clientId'?BigInt(value).toString():value;
 }
 requireThat(JSON.stringify(corrected)!==JSON.stringify(current),'CORRECTION_UNCHANGED','Корректировка не изменилась',409);
 return corrected;
}

export function projectLegacyVisit(row,visibleClientIds=new Set()){
 const correction=row.operator_correction_json??{};
 const linked=correction.clientId&&visibleClientIds.has(correction.clientId)?correction.clientId:null;
 const sourceNames=Array.isArray(row.services_json)?row.services_json.map(service=>typeof service==='string'?service:service?.service_name).filter(name=>typeof name==='string'&&name.length>0):[];
 const starts=correction.startsAtLocal??row.starts_at_local;
 const safeCorrection=linked===correction.clientId?correction:{...correction};
 if(!linked)delete safeCorrection.clientId;
 return {...row,operator_correction_json:safeCorrection,
  effective_starts_at_local:starts,effective_visit_date_local:starts?.slice(0,10)??row.visit_date_local,
  effective_client_name:correction.clientName??row.client_name??null,
  effective_employee_name:correction.employeeName??row.employee_name??null,
  effective_status:correction.status??row.status??null,
  effective_service_names:correction.serviceNames??sourceNames,
  effective_note:correction.note??null,
  effective_client_id:linked};
}
