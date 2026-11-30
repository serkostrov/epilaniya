import {requireThat} from '../errors.mjs';
import {requireRecord} from '../access/auth.mjs';

const inputs={firstName:'first_name',lastName:'last_name',middleName:'middle_name'};
export const nameTokens=value=>String(value??'').normalize('NFC').toLocaleLowerCase('ru').match(/[\p{L}\p{M}]+(?:[-’'][\p{L}\p{M}]+)*/gu)??[];
export function structuredNameFields(request,current={}){
 const present=Object.keys(inputs).some(key=>Object.hasOwn(request,key));
 if(!present){
  if(Object.hasOwn(request,'fullName')&&request.fullName!==current.full_name)
   return{full_name:request.fullName,first_name:'',last_name:'',middle_name:'',name_original:request.fullName,name_parse_status:'unparsed'};
  return{};
 }
 const fields={};
 for(const [key,field]of Object.entries(inputs)){
  const value=Object.hasOwn(request,key)?request[key]:current[field]??'';
  requireThat(typeof value==='string'&&value.length<=120&&!/[\p{C}]/u.test(value),'CLIENT_NAME_INVALID','Часть ФИО должна быть строкой до 120 символов');
  fields[field]=value.trim().replace(/\s+/g,' ');
 }
 const full=[fields.last_name,fields.first_name,fields.middle_name].filter(Boolean).join(' ');
 // A legacy display value must never silently replace an unresolved full name.
 requireThat(full||!current.full_name,'CLIENT_NAME_REQUIRED','Укажите хотя бы одну часть ФИО');
 if(Object.hasOwn(request,'fullName'))requireThat(request.fullName.trim().replace(/\s+/g,' ')===full,'CLIENT_NAME_CONFLICT','Полное имя не совпадает с частями ФИО');
 return{...fields,full_name:full,name_original:current.name_original??current.full_name??full,name_parse_status:'manual'};
}

export async function classifyClientName(tx,actor,request){
 const allowed=new Set(['networkId','mode','clientId','expectedRevision','firstName','lastName','middleName','nameClassification']);
 requireThat(Object.keys(request).every(key=>allowed.has(key)),'CLIENT_NAME_REQUEST_INVALID','Классификация меняет только ФИО');
 requireThat(request.clientId&&Number.isInteger(request.expectedRevision),'REVISION_REQUIRED','Нужна версия клиента');
 await tx.lock(`client:${tx.networkId}:${request.clientId}`);
 const client=await tx.get('clients',request.clientId);requireRecord(actor,client);
 requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 const classification=request.nameClassification;
 requireThat(client.revision===request.expectedRevision,'REVISION_CONFLICT','Клиент изменился; повторите сверку',409);
 requireThat(classification&&classification.originalName===(client.full_name??''),'CLIENT_NAME_SOURCE_CHANGED','Исходное ФИО изменилось',409);
 requireThat(!client.name_parse_status||['unparsed','empty'].includes(client.name_parse_status),'CLIENT_NAME_ALREADY_REVIEWED','ФИО уже разобрано или отредактировано',409);
 requireThat(['complete','partial','ambiguous','empty'].includes(classification.status),'CLIENT_NAME_CLASSIFICATION_INVALID','Неизвестная категория ФИО');
 const fields=structuredNameFields(request,{});
 const sourceTokens=nameTokens(classification.originalName).sort(),outputTokens=nameTokens(fields.full_name).sort();
 if(['complete','partial'].includes(classification.status)){
  requireThat(sourceTokens.length>0&&JSON.stringify(sourceTokens)===JSON.stringify(outputTokens),'CLIENT_NAME_TOKEN_MISMATCH','Разбор не должен добавлять или терять части исходного ФИО');
  requireThat(classification.status!=='complete'||Object.values(inputs).every(key=>Boolean(fields[key])),'CLIENT_NAME_CLASSIFICATION_INVALID','Полное ФИО содержит три части');
  requireThat(classification.status!=='partial'||Object.values(inputs).some(key=>!fields[key]),'CLIENT_NAME_CLASSIFICATION_INVALID','В неполном ФИО одна из частей остаётся пустой');
 }else requireThat(!outputTokens.length&&(classification.status!=='empty'||!classification.originalName.trim()),'CLIENT_NAME_CLASSIFICATION_INVALID','Неоднозначное имя сохраняется без догадок');
 // Preserve original display and provenance; categorization is not a data correction.
 return{client:await tx.update('clients',client.recordID,{first_name:fields.first_name,last_name:fields.last_name,middle_name:fields.middle_name,name_original:client.name_original??classification.originalName,name_parse_status:classification.status},{expectedRevision:request.expectedRevision,audit:true})};
}
