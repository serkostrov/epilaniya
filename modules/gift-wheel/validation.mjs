import {requireThat} from '../domain/errors.mjs';
const ok=(condition)=>requireThat(condition,'GIFT_INPUT_INVALID','Проверьте данные колеса подарков',422);
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>obj(x)&&Object.keys(x).every(k=>keys.includes(k));
const str=(x,max=500)=>typeof x==='string'&&x.trim().length>0&&x.length<=max;
const id=x=>typeof x==='string'&&/^[1-9]\d*$/.test(x);
const url=x=>{try{return new URL(x).protocol==='https:';}catch{return false;}};
export const defaultGiftSettings=Object.freeze({enabled:false,title:'Колесо подарков',text:'Оставьте контакт, чтобы получить подарок',buttonText:'Получить подарок',prizes:[],validityDays:30,maxAttempts:1,attemptPeriod:'lifetime',attemptWindowDays:30,redisplayHours:24,delaySeconds:0,pages:['/'],sourceId:'',initialStageId:'',responsibleEmployeeId:null,branchId:null,afterWinText:'Мы свяжемся с вами',policyUrl:'',consents:[],legalReady:false,accentColor:'#7c3aed'});
export function validateSettings(s){
 ok(exact(s,Object.keys(defaultGiftSettings)));ok(Object.keys(defaultGiftSettings).every(k=>Object.hasOwn(s,k)));
 ok(typeof s.enabled==='boolean'&&typeof s.legalReady==='boolean');for(const k of ['title','text','buttonText','afterWinText'])ok(str(s[k],1000));
 ok(Array.isArray(s.prizes)&&s.prizes.length<=100&&s.prizes.every(p=>exact(p,['id','label','weight'])&&str(p.id,100)&&str(p.label,200)&&Number.isInteger(p.weight)&&p.weight>=0&&p.weight<=1000000)&&new Set(s.prizes.map(p=>p.id)).size===s.prizes.length);
 for(const [k,min,max] of [['validityDays',1,365],['maxAttempts',1,10],['attemptWindowDays',1,365],['redisplayHours',0,8760],['delaySeconds',0,600]])ok(Number.isInteger(s[k])&&s[k]>=min&&s[k]<=max);
 ok(['lifetime','rolling_days'].includes(s.attemptPeriod));ok(Array.isArray(s.pages)&&s.pages.length<=100&&s.pages.every(p=>typeof p==='string'&&/^\/(?:[^?#*\s]*\*?)?$/.test(p)));
 ok((s.sourceId===''||id(s.sourceId))&&(s.initialStageId===''||id(s.initialStageId))&&[s.branchId,s.responsibleEmployeeId].every(v=>v===null||id(v)));
 ok(s.policyUrl===''||url(s.policyUrl));ok(Array.isArray(s.consents)&&s.consents.length<=30&&s.consents.every(c=>exact(c,['id','text','url','required'])&&str(c.id,100)&&str(c.text,2000)&&typeof c.required==='boolean'&&(!c.url||url(c.url)))&&new Set(s.consents.map(c=>c.id)).size===s.consents.length);ok(/^#[0-9a-fA-F]{6}$/.test(s.accentColor));
 if(s.enabled)ok(s.legalReady&&url(s.policyUrl)&&s.consents.some(c=>c.required)&&id(s.sourceId)&&id(s.initialStageId)&&s.prizes.some(p=>p.weight>0));return structuredClone(s);
}
export function validateSubmission(r){
 ok(exact(r,['networkId','mode','widgetId','configVersion','customer','consents','attribution','website'])&&r.mode==='public_gift_wheel'&&id(r.networkId)&&str(r.widgetId,80)&&str(r.configVersion,100));
 ok(exact(r.customer,['firstName','phone'])&&str(r.customer.firstName,120)&&str(r.customer.phone,50));ok(obj(r.consents)&&Object.values(r.consents).every(v=>typeof v==='boolean'));
 ok(r.website===undefined||r.website==='');if(r.attribution!==undefined)ok(exact(r.attribution,['utmSource','utmMedium','utmCampaign','utmContent','utmTerm','rawSource'])&&Object.values(r.attribution).every(v=>typeof v==='string'&&v.length<=500));
}
