import {requireThat} from '../errors.mjs';

const HASH=/^[a-f0-9]{64}$/;
export const SOURCE_VISIT_STATES=Object.freeze({
 'Ожидание клиента':'booked',
 'Клиент подтвердил':'confirmed',
 'Клиент пришёл':'arrived',
 'Клиент не пришёл':'no_show',
});

/** Exact decimal conversion. A missing amount is not an explicit zero. */
export function sourceRublesToMinor(value){
 if(value===null||value===undefined||value==='')return null;
 requireThat(typeof value==='string'||typeof value==='number'&&Number.isFinite(value),
  'SOURCE_AMOUNT_INVALID','Некорректная сумма строки',422);
 const text=String(value).trim().replace(/[\s\u00a0\u202f]/gu,'').replace(',','.');
 requireThat(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(text),
  'SOURCE_AMOUNT_INVALID','Некорректная сумма строки',422);
 const [whole,fraction='']=text.split('.');
 const minor=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
 requireThat(minor<=BigInt(Number.MAX_SAFE_INTEGER),'SOURCE_AMOUNT_INVALID','Сумма строки слишком велика',422);
 return minor.toString();
}

function localParts(format,instant){
 const parts=Object.fromEntries(format.formatToParts(instant).map(part=>[part.type,part.value]));
 return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** No implicit timezone, DST gap adjustment or choice between repeated times. */
export function sourceLocalToInstant(value,timeZone){
 requireThat(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(value),
  'SOURCE_TIME_INVALID','Некорректное время записи',422);
 const local=value.replace(' ','T'),wall=Date.parse(`${local}Z`);
 requireThat(Number.isFinite(wall)&&new Date(wall).toISOString().slice(0,19)===local&&Number(local.slice(0,4))>0,
  'SOURCE_TIME_INVALID','Некорректное время записи',422);
 let formatter;
 try{
  requireThat(typeof timeZone==='string'&&timeZone.length>0,'SOURCE_TIMEZONE_REQUIRED','Укажите часовой пояс филиала',422);
  formatter=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 }catch{requireThat(false,'SOURCE_TIMEZONE_REQUIRED','Укажите часовой пояс филиала',422);}
 const offsets=new Set();
 // Sampling both sides of a transition discovers the possible local offsets.
 for(let hour=-48;hour<=48;hour+=6){
  const sample=wall+hour*3600000;
  offsets.add(Date.parse(`${localParts(formatter,sample)}Z`)-sample);
 }
 const matches=[...offsets].map(offset=>wall-offset).filter(instant=>localParts(formatter,instant)===local);
 requireThat(matches.length===1,'SOURCE_TIME_AMBIGUOUS','Время записи требует уточнения часового пояса',422);
 return new Date(matches[0]).toISOString();
}

export const normalizedSourceName=value=>typeof value==='string'
 ? value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru').replaceAll('ё','е') : '';

/** Caller resolves identities under a stable DB snapshot; this never invents them. */
export function planSourceVisit(source,{timeZone,state,clientId=null,employeeId=null,serviceIds=new Map()}={}){
 requireThat(source&&HASH.test(source.source_key??'')&&HASH.test(source.source_file_sha256??'')&&
  HASH.test(source.content_hash??'')&&typeof source.branch_id==='string',
  'SOURCE_VISIT_INVALID','Данные записи не прошли проверку',422);
 const correction=source.operator_correction_json??{};
 const raw=source.source_visit_json??{};
 requireThat(raw&&typeof raw==='object'&&!Array.isArray(raw)&&correction&&typeof correction==='object'&&!Array.isArray(correction),
  'SOURCE_VISIT_INVALID','Данные записи не прошли проверку',422);
 const status=correction.status??source.status;
 const stateCode=SOURCE_VISIT_STATES[status];
 requireThat(stateCode&&state?.active===true&&state.entity_kind==='visit'&&state.code===stateCode&&
  state.counts_as_attended===(stateCode==='arrived')&&state.occupies_slot===['booked','confirmed'].includes(stateCode),
  'SOURCE_VISIT_STATE_UNMAPPED','Настройте соответствующее состояние записи',422);
 const startsAt=sourceLocalToInstant(correction.startsAtLocal??source.starts_at_local,timeZone);
 const originalItems=source.services_json;
 requireThat(Array.isArray(originalItems)&&originalItems.length<=100,'SOURCE_VISIT_ITEMS_INVALID','Некорректный состав услуг',422);
 const renamed=correction.serviceNames;
 requireThat(renamed===undefined||Array.isArray(renamed)&&renamed.length===originalItems.length,
  'SOURCE_VISIT_ITEMS_REVIEW_REQUIRED','Уточните состав и суммы услуг записи',422);
 const items=originalItems.map((item,index)=>{
  requireThat(item&&typeof item==='object'&&!Array.isArray(item)&&typeof item.service_name==='string'&&item.service_name.trim(),
   'SOURCE_VISIT_ITEMS_INVALID','Некорректный состав услуг',422);
  const name=renamed?.[index]??item.service_name;
  requireThat(typeof name==='string'&&name.trim().length>0&&name.length<=1000,
   'SOURCE_VISIT_ITEMS_INVALID','Некорректное название услуги',422);
  return{
   line_number:String(index+1),name_snapshot:name,
   service_id:serviceIds.get(normalizedSourceName(name))??null,
   base_unit_price_minor:sourceRublesToMinor(item.base_price_rub),
   final_amount_minor:sourceRublesToMinor(item.final_price_rub),
   quantity:null,discount_bps:null,duration_minutes:null,
  };
 });
 return{
  visit:{
   branch_id:source.branch_id,client_id:clientId,employee_id:employeeId,
   client_name_snapshot:correction.clientName??source.client_name??null,
   employee_name_snapshot:correction.employeeName??source.employee_name??null,
   starts_at:startsAt,ends_at:null,duration_minutes:null,sum_durations:null,
   state_id:state.recordID,origin:'import',booking_policy_id:null,request_purpose:null,
   payment_state:null,note:correction.note??raw.comment??null,
   source_legacy_visit_id:source.recordID,
   source_key:source.source_key,source_file_sha256:source.source_file_sha256,
   source_content_hash:source.content_hash,
  },items,
  knownFinalAmountMinor:items.reduce((sum,item)=>sum+BigInt(item.final_amount_minor??0),0n).toString(),
  unknownAmountCount:items.filter(item=>item.final_amount_minor===null).length,
 };
}
