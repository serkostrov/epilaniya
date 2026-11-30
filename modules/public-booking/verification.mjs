import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { requireThat } from '../domain/errors.mjs';
import { normalizeContact } from '../domain/crm/clients.mjs';
import { VerificationStore } from './verification-store.mjs';
import { requireVerificationSecret, verificationSettings } from './verification-settings.mjs';
import { createVkProvider } from './verification-vk.mjs';
import { createSmsProvider } from './verification-sms.mjs';

export const phoneHash = value => createHash('sha256').update(value).digest('hex');
const mac = (key, value) => createHmac('sha256',key).update(value).digest('base64url');
const same = (a,b) => typeof a==='string' && typeof b==='string' && a.length===b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const iso = time => new Date(time).toISOString();
const validId = value => typeof value==='string' && /^[A-Za-z0-9_-]{20,64}$/.test(value);
let nextCleanup=0;
const publicError = (code,message,status=422) => ({error:{code,message},status});
const proofSecret = (settings,id) => mac(requireVerificationSecret(settings),`proof:${id}`);
const browserSecret = (settings,id) => mac(requireVerificationSecret(settings),`browser:${id}`);
const stateSecret = (settings,id) => mac(requireVerificationSecret(settings),`state:${id}`);
export const widgetSessionHash = (session,rawToken) => phoneHash(String(session?.nonce ?? rawToken));

function methodReady(method,settings) {
  requireVerificationSecret(settings);
  requireThat(['vk','telegram','sms'].includes(method) && settings[method]?.enabled===true,
    'VERIFICATION_METHOD_UNAVAILABLE','Этот способ подтверждения пока недоступен',503);
  if(method==='vk') {
    let ready=false;
    try {ready=new URL(settings.vk.redirectUri).pathname==='/api/public-phone/vk-callback';} catch {}
    requireThat(ready,
      'PHONE_VERIFICATION_CONFIGURATION','Подтверждение телефона не настроено',503);
    try {return createVkProvider(settings.vk);} catch {
      requireThat(false,'PHONE_VERIFICATION_CONFIGURATION','Подтверждение телефона временно недоступно',503);
    }
  }
  if(method==='sms') {
    try {return createSmsProvider(settings.sms);} catch {
      requireThat(false,'PHONE_VERIFICATION_CONFIGURATION','Подтверждение телефона временно недоступно',503);
    }
  }
  requireThat(typeof settings.telegram.botUsername==='string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(settings.telegram.botUsername)
    && typeof settings.telegram.sharedSecret==='string' && Buffer.byteLength(settings.telegram.sharedSecret)>=32,
    'PHONE_VERIFICATION_CONFIGURATION','Подтверждение телефона не настроено',503);
}

function contextMatches(row,config,sessionHash) {
  return row && String(row.network_id)===config.networkId && row.widget_id===config.id &&
    row.config_version===config.version && row.session_hash===sessionHash;
}
function owned(row,config,sessionHash,token) {
  requireThat(contextMatches(row,config,sessionHash) && typeof token==='string' && token.length===43 &&
    same(row.browser_hash,phoneHash(token)), 'PHONE_CHALLENGE_INVALID','Начните подтверждение телефона заново',403);
}
function view(row,settings,time) {
  const status = new Date(row.expires_at).getTime()<=time ? 'expired' : row.consumed_by ? 'failed' :
    row.status==='verified' ? 'verified' : row.status==='failed' ? 'failed' : 'pending';
  return {status,expiresAt:iso(new Date(row.expires_at).getTime()),
    ...(status==='verified'?{phoneVerification:`${row.id}.${proofSecret(settings,row.id)}`}:{})};
}
function startView(row,settings) {
  let authorizationUrl;
  if(row.method==='vk') authorizationUrl=createVkProvider(settings.vk).begin({state:stateSecret(settings,row.id),
    codeChallenge:row.provider_data.codeChallenge}).url;
  if(row.method==='telegram') authorizationUrl=`https://t.me/${settings.telegram.botUsername}?start=${stateSecret(settings,row.id)}`;
  return {challengeId:row.id,challengeToken:browserSecret(settings,row.id),expiresAt:iso(new Date(row.expires_at).getTime()),
    ...(authorizationUrl?{authorizationUrl}:{}),
    ...(row.method==='sms'?{deliveryStatus:row.provider_data.delivery??'unconfirmed'}:{})};
}

async function budgets(store,settings,config,phone,ip,method,time) {
  // Opaque keyed scopes keep phone numbers and IP addresses out of budget keys.
  // Counters are committed even when a later provider call has unknown effects.
  const scopes=[['phone',phone,900,10],['ip',ip,900,30]];
  if(method==='sms') scopes.push(['sms-minute',phone,60,1],['sms-hour',phone,3600,3],
    ['sms-day',phone,86400,10],['sms-network',config.networkId,86400,500]);
  for(const [kind,value,seconds,max] of scopes) {
    const start=Math.floor(time/(seconds*1000))*seconds;
    const hash=mac(settings.secret,JSON.stringify([kind,config.networkId,value]));
    if(!await store.budget(hash,start,max,iso((start+seconds)*1000)))
      return publicError('PHONE_VERIFICATION_RATE_LIMIT','Слишком много попыток. Попробуйте позже.',429);
  }
  return null;
}

export function createPhoneVerification({settings=verificationSettings(),now=Date.now,
  vkProvider,smsProvider,storeFactory=tx=>new VerificationStore(tx)}={}) {
  return {
    settings,
    async start(db,config,sessionHash,{phone:rawPhone,method,requestId},ip) {
      const provider=methodReady(method,settings);
      const phone=normalizeContact('phone',rawPhone);
      requireThat(typeof requestId==='string' && /^[A-Za-z0-9_-]{16,100}$/.test(requestId),
        'PHONE_REQUEST_ID_REQUIRED','Повторите подтверждение телефона',422);
      const id=mac(settings.secret,JSON.stringify(['challenge',config.networkId,config.id,sessionHash,requestId]));
      const time=now();
      const code=String(parseInt(createHmac('sha256',settings.secret).update(`sms:${id}`).digest('hex').slice(0,12),16)%1000000).padStart(6,'0');
      const prepared=await db.transaction(async tx=>{
        const store=storeFactory(tx); await tx.lock(`public-phone:start:${id}`);
        if(time>=nextCleanup && typeof store.prune==='function') {
          nextCleanup=time+60000;
          await store.prune(time);
        }
        const old=await store.get(id,{lock:true});
        if(old) {
          requireThat(contextMatches(old,config,sessionHash) && old.phone===phone && old.method===method,
            'PHONE_REQUEST_CONFLICT','Повторите исходную попытку подтверждения',409);
          return {row:old,fresh:false};
        }
        const limited=await budgets(store,settings,config,phone,ip,method,time);
        if(limited) return limited;
        const verifier=randomBytes(32).toString('base64url');
        const data=method==='vk'?{codeVerifier:verifier,codeChallenge:createHash('sha256').update(verifier).digest('base64url')}:
          method==='sms'?{delivery:'sending'}:{};
        const row=await store.create({id,network_id:config.networkId,widget_id:config.id,config_version:config.version,
          session_hash:sessionHash,browser_hash:phoneHash(browserSecret(settings,id)),phone,method,state_hash:phoneHash(stateSecret(settings,id)),
          status:'pending',provider_data:data,code_hash:method==='sms'?mac(settings.secret,`code:${id}:${code}`):null,
          proof_hash:phoneHash(proofSecret(settings,id)),created_at:iso(time),expires_at:iso(time+(method==='sms'?300000:600000))});
        return {row,fresh:true};
      },{networkId:config.networkId,actorId:config.machineActorId});
      if(prepared.error) return prepared;
      let row=prepared.row;
      if(prepared.fresh && method==='sms') {
        let delivery='unconfirmed';
        try { await (smsProvider??provider).sendCode({phone,code,requestId:id,expiresAt:iso(time+300000)}); delivery='accepted'; } catch {}
        row=await db.transaction(async tx=>{
          const store=storeFactory(tx),current=await store.get(id,{lock:true});
          return store.update(id,{provider_data:{...current.provider_data,delivery}});
        },{networkId:config.networkId,actorId:config.machineActorId});
      }
      return startView(row,settings);
    },
    async status(tx,config,sessionHash,{challengeId,challengeToken}) {
      requireVerificationSecret(settings);
      requireThat(validId(challengeId),'PHONE_CHALLENGE_INVALID','Начните подтверждение заново',403);
      const row=await storeFactory(tx).get(challengeId);
      owned(row,config,sessionHash,challengeToken);
      return view(row,settings,now());
    },
    async code(tx,config,sessionHash,{challengeId,challengeToken,code}) {
      requireVerificationSecret(settings);
      requireThat(validId(challengeId) && typeof code==='string' && /^\d{6}$/.test(code),
        'PHONE_CODE_INVALID','Введите шестизначный код',422);
      const store=storeFactory(tx),row=await store.get(challengeId,{lock:true});
      owned(row,config,sessionHash,challengeToken);
      const time=now();
      if(row.method==='sms' && row.status==='verified' && !row.consumed_by && new Date(row.expires_at).getTime()>time)
        return view(row,settings,time);
      if(row.method!=='sms' || row.status!=='pending' || new Date(row.expires_at).getTime()<=time || row.attempts>=5)
        return publicError('PHONE_CHALLENGE_EXPIRED','Начните подтверждение телефона заново',409);
      if(!same(row.code_hash,mac(settings.secret,`code:${row.id}:${code}`))) {
        const attempts=row.attempts+1;
        await store.update(row.id,{attempts,...(attempts>=5?{status:'failed'}:{})});
        return publicError('PHONE_CODE_INVALID','Код не подошёл. Проверьте его и попробуйте снова.',422);
      }
      return view(await store.update(row.id,{status:'verified',verified_at:iso(time),expires_at:iso(time+1800000),provider_data:{}}),settings,time);
    },
    async vkBegin(tx,state) {
      methodReady('vk',settings);
      requireThat(validId(state),'PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
      const store=storeFactory(tx),row=await store.byState(phoneHash(state),{lock:true});
      requireThat(row?.method==='vk','PHONE_CHALLENGE_INVALID','Подтверждение недействительно',403);
      if(row.status==='verified') return {done:true,row};
      requireThat(row.status==='pending' && new Date(row.expires_at).getTime()>now(),
        'PHONE_CHALLENGE_EXPIRED','Начните подтверждение заново',409);
      await store.update(row.id,{status:'processing'});
      return {done:false,row};
    },
    async vkComplete(db,row,{code,deviceId,state},config) {
      let identity;
      try { identity=await (vkProvider??createVkProvider(settings.vk)).complete({code,deviceId,state,codeVerifier:row.provider_data.codeVerifier}); } catch {}
      return db.transaction(async tx=>{
        const store=storeFactory(tx),current=await store.get(row.id,{lock:true}),time=now();
        if(current.status!=='processing' || new Date(current.expires_at).getTime()<=time) return false;
        let phone;
        try { if(identity) phone=normalizeContact('phone',identity.phone.startsWith('+')?identity.phone:'+'+identity.phone); } catch {}
        const accepted=phone===current.phone && config.version===current.config_version && config.networkId===String(current.network_id);
        await store.update(current.id,accepted?{status:'verified',verified_at:iso(time),expires_at:iso(time+1800000),
          provider_subject:identity.subject,provider_data:{}}:{status:'failed',provider_data:{}});
        return accepted;
      },{networkId:config.networkId,actorId:config.machineActorId});
    },
    async telegram(tx,event,loadConfig) {
      methodReady('telegram',settings);
      // Old Telegram updates cannot authorize a later challenge after event
      // retention expires. The relay signs the original Telegram message date.
      if(!Number.isSafeInteger(event.sentAt) || Math.abs(now()/1000-event.sentAt)>600) return {ok:true,action:'ignored'};
      const store=storeFactory(tx),provider=`telegram:${settings.telegram.botUsername}`;
      const previous=await store.event(provider,event.updateId),hash=phoneHash(JSON.stringify(event));
      if(previous) {
        requireThat(previous.event_hash===hash,'PHONE_EVENT_CONFLICT','Событие изменено',409);
        return previous.response;
      }
      // Use the same lock order for /start and contact updates.
      await tx.lock(`public-phone:telegram:${event.subject}`);
      let row,action='ignored';
      if(event.kind==='start') {
        row=await store.byState(phoneHash(event.state),{lock:true});
        if(row?.method==='telegram' && row.status==='pending' && new Date(row.expires_at).getTime()>now()) {
          const config=await loadConfig(tx,row);
          if(config.version===row.config_version && config.networkId===String(row.network_id)) {
            await store.claimTelegram(row,event.subject); action='request_contact';
          }
        }
      } else {
        row=await store.pendingTelegram(event.subject);
        if(row && new Date(row.expires_at).getTime()>now()) {
          const config=await loadConfig(tx,row);
          let phone;
          try { phone=normalizeContact('phone',event.phone.startsWith('+')?event.phone:'+'+event.phone); } catch {}
          const accepted=phone===row.phone && config.version===row.config_version && config.networkId===String(row.network_id);
          const time=now();
          await store.update(row.id,accepted?{status:'verified',verified_at:iso(time),expires_at:iso(time+1800000),provider_data:{}}:
            {status:'failed',provider_data:{}});
          action=accepted?'verified':'rejected';
        }
      }
      const response={ok:true,action};
      await store.saveEvent(provider,event.updateId,hash,response);
      return response;
    },
  };
}

export async function cleanupPhoneVerification(db,{now=Date.now(),limit=500}={}) {
  return db.transaction(tx=>new VerificationStore(tx).prune(now,limit));
}

// Invoked inside WF-04's savepoint BEFORE any client lookup or history checks.
// Consumption rolls back with an unsuccessful booking. Exact receipt replays
// are handled by Engine before this function, including after session renewal.
export async function consumePhoneVerification(tx,config,input,{storeFactory=t=>new VerificationStore(t),sessionHash}={}) {
  if(config.phoneVerification?.required!==true) return;
  const token=input.phoneVerification;
  requireThat(typeof token==='string' && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(token),
    'PHONE_VERIFICATION_REQUIRED','Сначала подтвердите номер телефона',403);
  const [id,secret]=token.split('.'),store=storeFactory(tx),row=await store.get(id,{lock:true});
  const phone=normalizeContact('phone',input.customer.phone);
  requireThat(row && String(row.network_id)===config.networkId && row.widget_id===config.id && row.config_version===config.version &&
    typeof sessionHash==='string' && row.session_hash===sessionHash &&
    row.phone===phone && row.status==='verified' && !row.consumed_by && new Date(row.expires_at).getTime()>Date.now() &&
    config.phoneVerification.methods.includes(row.method) && same(row.proof_hash,phoneHash(secret)),
    'PHONE_VERIFICATION_REQUIRED','Подтвердите номер телефона заново',403);
  requireThat(tx.operationId,'PHONE_VERIFICATION_INTERNAL','Не удалось подтвердить запись',503);
  await store.update(id,{consumed_by:tx.operationId});
}
