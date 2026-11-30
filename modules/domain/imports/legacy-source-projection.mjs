import {readPolicy} from '../access/auth.mjs';
import {DomainError} from '../errors.mjs';

const publicFields=['specialization','created_by','created_at_local','source','client_category','comment','paid_fully_label','information_status','information_name','information_date'];
const contactFields=['phone','email'];
export function canReadSourceContacts(actor){
 try{readPolicy(actor,'client_contacts');return true;}catch(error){if(error instanceof DomainError&&error.status===403)return false;throw error;}
}
export function projectSourceVisit(value,allowContacts=false){
 let raw=value;
 if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{return {};}}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {};
 const result={};
 for(const key of [...publicFields,...(allowContacts?contactFields:[])]){
  const field=raw[key];
  if(Object.hasOwn(raw,key)&&(field===null||typeof field==='string'||typeof field==='boolean'||typeof field==='number'&&Number.isFinite(field)))result[key]=field;
 }
 return result;
}
const serviceFields=['excelRow','service_category','service_name','base_price_rub','final_price_rub'];
export function projectSourceServices(value){
 let raw=value;
 if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{return [];}}
 if(!Array.isArray(raw))return [];
 return raw.flatMap(item=>{
  if(typeof item==='string')return [item];
  if(!item||typeof item!=='object'||Array.isArray(item))return [];
  const safe={};
  for(const key of serviceFields){const field=item[key];if(Object.hasOwn(item,key)&&(field===null||typeof field==='string'||typeof field==='number'&&Number.isFinite(field)))safe[key]=field;}
  return [safe];
 });
}
export function projectLegacySource(row,actor){
 if(!row||row.module!=='legacy_visits')return row;
 return {...row,source_visit_json:projectSourceVisit(row.source_visit_json,canReadSourceContacts(actor)),services_json:projectSourceServices(row.services_json)};
}
