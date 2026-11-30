import {randomInt,randomBytes} from 'node:crypto';
import {normalizeContact,clientSave,leadCreate} from '../domain/crm/clients.mjs';
import {createTransitionTasks} from '../domain/crm/sales-tasks.mjs';
import {authorizeCommand,authorizeEdit,readPolicy,filterRecords,requireRecord} from '../domain/access/auth.mjs';
import {requireThat} from '../domain/errors.mjs';
import {digest} from '../domain/store.mjs';
import {loadGiftConfig} from './config.mjs';
import {validateSubmission} from './validation.mjs';
const check=(value,code,message,status=422)=>requireThat(value,code,message,status);
export async function publicGiftWheel(tx,actor,r,{key,loadConfig=loadGiftConfig}={}){
 validateSubmission(r);const c=await loadConfig(tx,r.widgetId);check(actor.id===c.machineActorId&&r.networkId===c.networkId,'PUBLIC_ACTOR_FORBIDDEN','Виджет недоступен',403);check(c.enabled&&c.legalReady,'GIFT_DISABLED','Колесо недоступно',503);check(r.configVersion===c.version,'GIFT_CONFIG_CHANGED','Настройки изменились',409);
 check(Object.keys(r.consents).every(k=>c.consents.some(x=>x.id===k))&&c.consents.every(x=>!x.required||r.consents[x.id]===true),'CONSENT_REQUIRED','Отметьте обязательные согласия');
 const phone=normalizeContact('phone',r.customer.phone);await tx.lock(`contact:${tx.networkId}:phone:${phone}`);await tx.lock(`gift-attempt:${tx.networkId}:${r.widgetId}:${phone}`);
 const args=[tx.networkId,r.widgetId,phone];let filter='';if(c.attemptPeriod==='rolling_days'){args.push(c.attemptWindowDays);filter=" AND issued_at >= now() - ($4::integer * interval '1 day')";}
 const attempts=await tx.query(`SELECT count(*)::integer AS count FROM epilaniya_gift_wheel_gifts WHERE network_id=$1 AND widget_id=$2 AND phone=$3${filter}`,args);check(attempts.rows[0].count<c.maxAttempts,'GIFT_ATTEMPTS_EXHAUSTED','Попытки закончились',429);
 const contacts=await tx.list('client_contacts',{where:{kind:'phone',normalized_value:phone,active:'true'},limit:100000});check(contacts.length<100000,'CONTACT_REVIEW_REQUIRED','Не удалось оформить подарок',409);const ids=[...new Set(contacts.map(x=>x.client_id))];check(ids.length<=1,'CONTACT_REVIEW_REQUIRED','Не удалось оформить подарок',409);const existingClient=ids.length===1;let clientId=ids[0];
 if(!clientId)clientId=(await clientSave(tx,actor,{firstName:r.customer.firstName,fullName:r.customer.firstName,contacts:[{kind:'phone',value:phone,primary:true}]})).client.recordID;
 const stage=await tx.get('lifecycle_states',c.initialStageId);requireRecord(actor,stage);check(stage.entity_kind==='lead'&&stage.active&&!stage.is_terminal,'INVALID_STATE','Этап недоступен',409);
 const {lead}=await leadCreate(tx,actor,{...r.attribution,clientId,branchId:c.branchId,sourceId:c.sourceId,responsibleEmployeeId:c.responsibleEmployeeId,origin:'widget',sourceSystem:`gift-wheel:${r.widgetId}`,pipelineCode:stage.pipeline_code||'default',evidence:{widgetId:r.widgetId,configVersion:c.version,customer:{firstName:r.customer.firstName,phone},consents:c.consents.map(x=>({id:x.id,text:x.text,url:x.url??null,accepted:r.consents[x.id]===true})),acceptedAt:new Date().toISOString()}},{skipAutomation:true,initialStageId:c.initialStageId,skipClientSourceUpdate:existingClient});
 const sum=c.prizes.reduce((n,p)=>n+p.weight,0);check(Number.isSafeInteger(sum)&&sum>0,'GIFT_CONFIGURATION','Подарки не настроены',503);let number=randomInt(sum),prize;for(const p of c.prizes){if(number<p.weight){prize=p;break;}number-=p.weight;}
 const issued=new Date(),expires=new Date(issued.getTime()+c.validityDays*86400000),code=randomBytes(16).toString('hex').toUpperCase();
 await tx.query('INSERT INTO epilaniya_gift_wheel_gifts(network_id,widget_id,operation_key,input_hash,phone,client_id,lead_id,code,prize_id,label,after_win_text,issued_at,expires_at,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,\'issued\')',[tx.networkId,r.widgetId,key,digest(r),phone,clientId,lead.recordID,code,prize.id,prize.label,c.afterWinText,issued.toISOString(),expires.toISOString()]);
 await createTransitionTasks(tx,actor,lead,{recordID:`gift:${code}`,effect_codes_json:[{code:'create_task',title:`Связаться с клиентом по подарку ${prize.label}`,dueInMinutes:30,assignment:c.responsibleEmployeeId?'lead_responsible':'unassigned'}]});await tx.audit('leads',lead.recordID,'gift_issued',null,{code,prizeId:prize.id,label:prize.label,expiresAt:expires.toISOString()},'');
 return{gift:{code,prizeId:prize.id,label:prize.label,expiresAt:expires.toISOString(),state:'issued',afterWinText:c.afterWinText}};
}
export async function giftWheelStatus(tx,actor,r){
 authorizeCommand(actor,'WF-03');readPolicy(actor,'leads');authorizeEdit(actor,'leads',{});check(Object.keys(r).every(k=>['networkId','mode','leadId','giftCode','giftState','expectedGiftRevision'].includes(k))&&r.mode==='gift_wheel_status'&&['confirmed','used'].includes(r.giftState)&&Number.isInteger(r.expectedGiftRevision)&&r.expectedGiftRevision>0,'GIFT_INPUT_INVALID','Некорректное действие');
 const lead=await tx.get('leads',r.leadId,{lock:true});requireRecord(actor,lead);check(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);
 const row=(await tx.query('SELECT * FROM epilaniya_gift_wheel_gifts WHERE network_id=$1 AND lead_id=$2 AND code=$3 FOR UPDATE',[tx.networkId,r.leadId,r.giftCode])).rows[0];check(row,'GIFT_NOT_FOUND','Подарок не найден',404);check(row.revision===r.expectedGiftRevision,'REVISION_CONFLICT','Подарок уже изменён',409);check(new Date(row.expires_at)>new Date(),'GIFT_EXPIRED','Срок подарка истёк',409);check((row.state==='issued'&&r.giftState==='confirmed')||(row.state==='confirmed'&&r.giftState==='used'),'GIFT_STATE_INVALID','Недопустимый переход',409);
 await tx.query('UPDATE epilaniya_gift_wheel_gifts SET state=$1,revision=revision+1 WHERE network_id=$2 AND code=$3',[r.giftState,tx.networkId,r.giftCode]);await tx.audit('leads',lead.recordID,'gift_status',{code:row.code,state:row.state},{code:row.code,state:r.giftState},'');return{gift:{code:row.code,state:r.giftState,revision:row.revision+1}};
}
