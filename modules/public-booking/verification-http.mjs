import { createHmac, timingSafeEqual } from 'node:crypto';
import { requireThat, failure } from '../domain/errors.mjs';
import { widgetBinding, publishedWidget } from './config.mjs';
import { verifySession } from './session.mjs';
import { exact } from './validation.mjs';
import { createRateLimiter, clientAddress } from './rate-limit.mjs';
import { createPhoneVerification, widgetSessionHash, phoneHash } from './verification.mjs';
import { verificationSettings } from './verification-settings.mjs';
import { VerificationStore } from './verification-store.mjs';

const limiter=createRateLimiter();
function json(res,status,body) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store',
    'x-content-type-options':'nosniff','referrer-policy':'no-referrer'});
  res.end(JSON.stringify(body));
}
async function rawBody(req) {
  let size=0; const parts=[];
  for await(const part of req) {
    size+=part.length; requireThat(size<=8192,'REQUEST_TOO_LARGE','Слишком большой запрос',413); parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}
function parse(raw) {
  let value;
  try { value=JSON.parse(raw); } catch {}
  requireThat(value && typeof value==='object' && !Array.isArray(value),'INVALID_JSON','Проверьте запрос',400);
  return value;
}
function handleError(res,error) {
  if(['42P01','42703'].includes(error.code)) return json(res,503,{ok:false,error:{code:'PHONE_VERIFICATION_UNAVAILABLE',message:'Подтверждение телефона временно недоступно'}});
  const result=failure(error);
  json(res,result.status,{ok:false,error:{code:result.error.code,message:result.error.message}});
}
function limited(req,res,match,{cors=true}={}) {
  const retry=limiter.check(req,match);
  if(!retry) return false;
  // Only a fixed rejection is exposed; successful requests still check live CORS.
  if(cors) try {
    const origin=req.headers.origin,parsed=new URL(origin);
    if(parsed.origin===origin && ['https:','http:'].includes(parsed.protocol)) {
      res.setHeader('access-control-allow-origin',origin);res.setHeader('vary','Origin');
    }
  } catch {}
  res.setHeader('retry-after',String(retry));
  json(res,429,{ok:false,error:{code:'RATE_LIMIT',message:'Слишком много запросов. Попробуйте позже.'}});
  return true;
}
async function configForRow(tx,row,resolveBinding,loadConfig) {
  const binding=resolveBinding(row.widget_id);
  requireThat(binding.networkId===String(row.network_id),'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
  tx.networkId=binding.networkId;tx.actorId=binding.machineActorId;
  return loadConfig(tx,row.widget_id,binding);
}
function callbackPage(res) {
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
    'x-content-type-options':'nosniff',
    'content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
  res.end('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Подтверждение телефона</title><body><p>Вернитесь к форме записи — результат подтверждения появится в ней. Эту вкладку можно закрыть.</p></body></html>');
}

export async function handlePhoneVerification(req,res,{db,resolveBinding=widgetBinding,loadConfig=publishedWidget,
  verify=verifySession,service}={}) {
  const url=new URL(req.url,'http://127.0.0.1');
  const match=url.pathname.match(/^\/public\/booking\/([\w-]{3,80})\/(verify-start|verify-status|verify-code)$/);
  const vkCallback=url.pathname==='/api/public-phone/vk-callback';
  const telegramCallback=url.pathname==='/api/public-phone/telegram';
  if(!match && !vkCallback && !telegramCallback) return false;
  try {
    if(limited(req,res,match,{cors:!!match})) return true;
    service??=createPhoneVerification();
    const settings=service.settings;
    if(telegramCallback) {
      requireThat(req.method==='POST' && !url.search,'METHOD_NOT_ALLOWED','Метод недоступен',405);
      const secret=settings.telegram.sharedSecret,timestamp=req.headers['x-phone-relay-timestamp'],signature=req.headers['x-phone-relay-signature'];
      requireThat(settings.telegram.enabled===true && typeof secret==='string' && Buffer.byteLength(secret)>=32,
        'PHONE_VERIFICATION_UNAVAILABLE','Подтверждение недоступно',503);
      requireThat(typeof timestamp==='string' && /^\d{10,12}$/.test(timestamp) &&
        Math.abs(Date.now()/1000-Number(timestamp))<=300 && typeof signature==='string' && /^[a-f0-9]{64}$/.test(signature),
        'PHONE_RELAY_FORBIDDEN','Подтверждение недействительно',403);
      const raw=await rawBody(req),expected=createHmac('sha256',secret).update(`${timestamp}.${raw}`).digest('hex');
      requireThat(timingSafeEqual(Buffer.from(signature),Buffer.from(expected)), 'PHONE_RELAY_FORBIDDEN','Подтверждение недействительно',403);
      const event=parse(raw);
      exact(event,event.kind==='start'?['v','kind','state','subject','chatId','updateId','sentAt']:['v','kind','phone','subject','chatId','updateId','sentAt']);
      requireThat(event.v===1 && ['start','contact'].includes(event.kind) &&
        typeof event.subject==='string' && /^[1-9]\d{0,15}$/.test(event.subject) && event.subject===event.chatId &&
        typeof event.updateId==='string' && /^\d{1,16}$/.test(event.updateId) &&
        Number.isSafeInteger(event.sentAt) && event.sentAt>0 &&
        (event.kind==='start'? typeof event.state==='string' && /^[A-Za-z0-9_-]{32,64}$/.test(event.state):
          typeof event.phone==='string' && event.phone.length<=30 && /^\+?[0-9][0-9 ()-]*$/.test(event.phone)),
        'PHONE_RELAY_INVALID','Подтверждение недействительно',422);
      const result=await db.transaction(tx=>service.telegram(tx,event,(t,row)=>configForRow(t,row,resolveBinding,loadConfig)));
      json(res,200,result);return true;
    }
    if(vkCallback) {
      requireThat(req.method==='GET','METHOD_NOT_ALLOWED','Метод недоступен',405);
      requireThat([...url.searchParams.keys()].every(k=>['state','code','device_id','error','error_description','type','expires_in','ext_id'].includes(k)) &&
        [...new Set(url.searchParams.keys())].every(k=>url.searchParams.getAll(k).length===1),
        'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',400);
      const state=url.searchParams.get('state');
      const begun=await db.transaction(async tx=>{
        requireThat(typeof state==='string' && /^[A-Za-z0-9_-]{43}$/.test(state),'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
        const row=await new VerificationStore(tx).byState(phoneHash(state));
        requireThat(row,'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
        const config=await configForRow(tx,row,resolveBinding,loadConfig);
        requireThat(config.phoneVerification.methods.includes('vk') && config.version===row.config_version,
          'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
        return {...await service.vkBegin(tx,state),config};
      });
      if(!begun.done) await service.vkComplete(db,begun.row,{state,code:url.searchParams.get('code'),deviceId:url.searchParams.get('device_id')},begun.config);
      callbackPage(res);return true;
    }
    requireThat(!url.search,'NOT_FOUND','Маршрут не найден',404);
    requireThat(['POST','OPTIONS'].includes(req.method),'METHOD_NOT_ALLOWED','Метод недоступен',405);
    const [,id,action]=match,binding=resolveBinding(id);
    const config=await db.transaction(tx=>loadConfig(tx,id,binding),{networkId:binding.networkId,actorId:binding.machineActorId});
    requireThat(req.headers.origin===config.frameOrigin,'ORIGIN_FORBIDDEN','Этот сайт не может использовать виджет',403);
    res.setHeader('access-control-allow-origin',config.frameOrigin);res.setHeader('vary','Origin');
    res.setHeader('access-control-allow-methods','POST, OPTIONS');
    res.setHeader('access-control-allow-headers','Content-Type, X-Widget-Session');
    if(req.method==='OPTIONS') {res.writeHead(204);res.end();return true;}
    requireThat(req.headers['content-type']?.split(';')[0]==='application/json','CONTENT_TYPE','Требуется JSON',415);
    const token=req.headers['x-widget-session'],session=verify(token,config,req.headers.origin);
    const sessionHash=widgetSessionHash(session,token),value=parse(await rawBody(req));
    let result;
    if(action==='verify-start') {
      exact(value,['phone','method','requestId']);
      requireThat(typeof value.phone==='string' && value.phone.length<=30 && typeof value.method==='string',
        'INVALID_PHONE','Проверьте телефон',422);
      requireThat(config.phoneVerification.methods.includes(value.method) && (config.legalReady===true || config.testMode===true),
        'VERIFICATION_METHOD_UNAVAILABLE','Подтверждение телефона временно недоступно',503);
      result=await service.start(db,config,sessionHash,value,clientAddress(req));
    } else {
      exact(value,action==='verify-code'?['challengeId','challengeToken','code']:['challengeId','challengeToken']);
      result=await db.transaction(tx=>action==='verify-code'?service.code(tx,config,sessionHash,value):service.status(tx,config,sessionHash,value),
        {networkId:config.networkId,actorId:config.machineActorId});
    }
    if(result.error) json(res,result.status,{ok:false,error:result.error});
    else json(res,200,result);
    return true;
  } catch(error) {handleError(res,error);return true;}
}
