import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readRegistry } from '../domain/config.mjs';
import { createNativeClient } from '../domain/access/native-client.mjs';
import { actorContext, authorizeCommand, authorizeReplay } from '../domain/access/auth.mjs';
import { resolveNativeActions } from '../domain/access/native-access.mjs';
import { commandDigest } from '../domain/store.mjs';
import { requireThat, failure, databaseError } from '../domain/errors.mjs';
import { clientAddress } from '../public-booking/rate-limit.mjs';
import { giftBinding, loadGiftConfig } from './config.mjs';

function secret() {
  let value = process.env.GIFT_WHEEL_SESSION_SECRET;
  try { value ??= fs.readFileSync(path.join(ROOT, '.runtime/gift-wheel-session-secret'), 'utf8').trim(); } catch {}
  requireThat(value?.length >= 32, 'GIFT_CONFIGURATION', 'Сервис временно недоступен', 503);
  return value;
}
const sign = (body, key) => createHmac('sha256', key).update(body).digest('base64url');
export function issueGiftSession(binding, origin, key = secret()) {
  const body = Buffer.from(JSON.stringify({ widgetId: binding.id, networkId: binding.networkId, machineActorId: binding.machineActorId, frameOrigin: binding.frameOrigin, origin, expires: Date.now() + 1800000, nonce: randomUUID() })).toString('base64url');
  return `${body}.${sign(body, key)}`;
}
export function verifyGiftSession(token, binding, origin, key = secret()) {
  requireThat(typeof token === 'string' && token.length < 2000, 'SESSION_REQUIRED', 'Откройте форму заново', 401);
  const [body, signature, ...extra] = token.split('.');
  const expected = sign(body ?? '', key);
  requireThat(!extra.length && /^[A-Za-z0-9_-]+$/.test(body ?? '') && /^[A-Za-z0-9_-]+$/.test(signature ?? '') && signature?.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected)), 'SESSION_REQUIRED', 'Откройте форму заново', 401);
  let session;
  try { session = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch {}
  requireThat(session?.expires > Date.now() && session.widgetId === binding.id && session.networkId === binding.networkId && session.machineActorId === binding.machineActorId && session.frameOrigin === binding.frameOrigin && (binding.origins.includes(session.origin) || session.origin === binding.frameOrigin) && origin === binding.frameOrigin, 'SESSION_EXPIRED', 'Откройте форму заново', 401);
  return session;
}

export function createGiftRateLimiter({ now = Date.now, capacity = 10000 } = {}) {
  const entries = new Map();
  const take = (key, limit, time) => {
    let entry = entries.get(key);
    if (!entry) { if (entries.size >= capacity) return 60; entry = { count: 0, until: time + 60000 }; entries.set(key, entry); }
    if (entry.count >= limit) return Math.max(1, Math.ceil((entry.until - time) / 1000));
    entry.count++; return 0;
  };
  return { check(req, match) {
    const time = now();
    for (const [key, entry] of entries) if (entry.until <= time) entries.delete(key);
    const ip = clientAddress(req), ingress = take(JSON.stringify(['ingress', ip]), 300, time);
    if (ingress) return ingress;
    if (!match || !['POST', 'OPTIONS'].includes(req.method)) return 0;
    return take(JSON.stringify([req.method, ip, match[1], match[2]]), req.method === 'OPTIONS' ? 60 : match[2] === 'spin' ? 10 : 60, time);
  } };
}
const rate = createGiftRateLimiter(), clients = new Map();
function exact(value, keys) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)), 'INVALID_PUBLIC_FIELDS', 'Проверьте данные формы', 422);
}
function validateSpin(value) {
  exact(value, ['configVersion', 'customer', 'consents', 'attribution', 'website']);
  requireThat(typeof value.configVersion === 'string' && value.configVersion.length > 0 && value.configVersion.length <= 100, 'INVALID_PUBLIC_FIELDS', 'Обновите форму', 422);
  exact(value.customer, ['firstName', 'phone']);
  requireThat(typeof value.customer.firstName === 'string' && value.customer.firstName.trim().length > 0 && value.customer.firstName.length <= 80 && typeof value.customer.phone === 'string' && value.customer.phone.length <= 30 && value.customer.phone.length > 0, 'INVALID_PUBLIC_FIELDS', 'Проверьте контактные данные', 422);
  exact(value.consents, Object.keys(value.consents ?? {}));
  requireThat(Object.keys(value.consents).length <= 50 && Object.entries(value.consents).every(([k,v]) => k.length <= 100 && typeof v === 'boolean'), 'INVALID_PUBLIC_FIELDS', 'Проверьте согласия', 422);
  if (value.attribution !== undefined) {
    exact(value.attribution, ['utmSource','utmMedium','utmCampaign','utmContent','utmTerm','rawSource']);
    requireThat(Object.values(value.attribution).every(v => typeof v === 'string' && v.length <= 200), 'INVALID_PUBLIC_FIELDS', 'Проверьте данные формы', 422);
  }
  requireThat(value.website === undefined || value.website === '', 'INVALID_PUBLIC_FIELDS', 'Проверьте данные формы', 422);
}
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; requireThat(size <= 8192, 'REQUEST_TOO_LARGE', 'Слишком большой запрос', 413); chunks.push(chunk); }
  let value; try { value = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { requireThat(false, 'INVALID_JSON', 'Некорректный запрос', 400); }
  exact(value, Object.keys(value ?? {})); return value;
}
function output(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data));
}
const publicFields = ['enabled','title','text','buttonText','validityDays','maxAttempts','attemptPeriod','attemptWindowDays','redisplayHours','delaySeconds','pages','afterWinText','policyUrl','consents','accentColor'];
export function publicGiftConfig(config) {
  const settings = config.settings ?? config;
  const result = Object.fromEntries(publicFields.filter(k => settings[k] !== undefined).map(k => [k, settings[k]]));
  result.prizes = (settings.prizes ?? []).map(({id,label}) => ({id,label}));
  result.consents = (settings.consents ?? []).map(({id,text,url,required}) => ({id,text,url,required}));
  result.parentOrigins = [...config.origins];
  result.version = config.version;
  return result;
}
export async function authorizeGiftReceipt(db, binding, request, response, { resolveActor = actorContext, resolveActions = resolveNativeActions } = {}) {
  await db.transaction(async tx => {
    const actor = await resolveActor(tx, binding.machineActorId, binding.networkId);
    actor.allowedActions = await resolveActions(tx, actor);
    authorizeCommand(actor, 'WF-02');
    await authorizeReplay(tx, actor, request);
    await authorizeReplay(tx, actor, response);
  }, { actorId: binding.machineActorId, networkId: binding.networkId });
}
export async function dispatchGiftWheel(binding, request, key, { db, native, flow = readRegistry().workflows['WF-02'], checkReplay = authorizeGiftReceipt } = {}) {
  requireThat(request.networkId === binding.networkId && request.widgetId === binding.id && request.mode === 'public_gift_wheel', 'PUBLIC_SELECTION_FORBIDDEN', 'Сервис недоступен', 403);
  native ??= clients.get(binding.id);
  if (!native) { native = createNativeClient({file: `gift-wheel-${binding.id}-client.json`}); clients.set(binding.id, native); }
  try {
    const execution = await native(`/automation/workflows/${flow.workflowID}/exec`, { method: 'POST', body: { stepID: flow.stepID, input: { request: {'@type':'String','@value':JSON.stringify(request)}, operationKey: {'@type':'String','@value':key} }, wait:true, async:false, trace:false } });
    const value = execution.results?.resultJSON?.['@value'];
    requireThat(typeof value === 'string', 'WORKFLOW_RESULT_MISSING', 'Не удалось подтвердить результат', 502);
    return { status: Number(execution.results?.statusCode?.['@value'] ?? 200), body: JSON.parse(value) };
  } catch (nativeError) {
    const hash = commandDigest('WF-02', request);
    const receipt = (await db.pool.query('SELECT network_id,operation_key,actor_id,command,request_hash,status,response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4 AND request_hash=$5', [binding.networkId,key,binding.machineActorId,'WF-02',hash])).rows[0];
    if (!receipt) {
      const prior = (await db.pool.query('SELECT network_id,operation_key,actor_id,command,request_hash FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4', [binding.networkId,key,binding.machineActorId,'WF-02'])).rows[0];
      if (prior && String(prior.network_id) === binding.networkId && prior.operation_key === key && String(prior.actor_id) === binding.machineActorId && prior.command === 'WF-02' && /^[a-f0-9]{64}$/.test(prior.request_hash ?? '') && prior.request_hash !== hash) {
        await checkReplay(db, binding, request); requireThat(false, 'IDEMPOTENCY_CONFLICT', 'Ключ уже использован для другого запроса', 409);
      }
      throw nativeError;
    }
    if (String(receipt.network_id) !== binding.networkId || receipt.operation_key !== key || String(receipt.actor_id) !== binding.machineActorId || receipt.command !== 'WF-02' || receipt.request_hash !== hash || !Number.isInteger(receipt.status) || receipt.status < 200 || receipt.status > 599 || typeof receipt.response?.ok !== 'boolean') throw nativeError;
    await checkReplay(db, binding, request, receipt.response);
    return {status:receipt.status, body:receipt.response};
  }
}
const safeMessages = {
  IDEMPOTENCY_CONFLICT:'Ключ уже использован для другого запроса',
  GIFT_ATTEMPTS_EXCEEDED:'Лимит попыток исчерпан',
  GIFT_CONFIG_CHANGED:'Настройки изменились. Обновите форму',
  GIFT_DISABLED:'Акция временно недоступна',
  INVALID_PUBLIC_FIELDS:'Проверьте данные формы',
  CONSENT_REQUIRED:'Отметьте обязательные согласия',
  INVALID_PHONE:'Укажите телефон с кодом страны',
  GIFT_REJECTED:'Подарок не выдан. Проверьте данные или свяжитесь с администратором.',
};
export async function handleGiftWheel(req, res, { db, resolveBinding = giftBinding, loadConfig = loadGiftConfig, issue = issueGiftSession, verify = verifyGiftSession, execute = dispatchGiftWheel, limiter = rate } = {}) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!url.pathname.startsWith('/public/gift-wheel/')) return false;
  try {
    const match = url.pathname.match(/^\/public\/gift-wheel\/v1\/([\w-]{3,80})\/(bootstrap|spin)$/);
    const retry = limiter.check(req, match);
    if (retry) {
      try { const origin = new URL(req.headers.origin); if (origin.origin === req.headers.origin && ['http:', 'https:'].includes(origin.protocol)) { res.setHeader('access-control-allow-origin', origin.origin); res.setHeader('vary', 'Origin'); } } catch {}
      res.setHeader('retry-after', String(retry)); output(res, 429, {ok:false,error:{code:'RATE_LIMIT',message:'Слишком много запросов. Повторите позже.'}}); return true; }
    requireThat(match && !url.search, 'NOT_FOUND', 'Маршрут не найден', 404);
    requireThat(req.method === 'POST' || req.method === 'OPTIONS', 'METHOD_NOT_ALLOWED', 'Метод недоступен', 405);
    const [, id, action] = match, binding = resolveBinding(id), origin = req.headers.origin;
    const allowed = action === 'bootstrap' ? binding.origins.includes(origin) || origin === binding.frameOrigin : origin === binding.frameOrigin;
    requireThat(allowed, 'ORIGIN_FORBIDDEN', 'Этот сайт не может использовать форму', 403);
    res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'Content-Type, Idempotency-Key, X-Widget-Session'); res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
    requireThat(req.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Требуется JSON', 415);
    const value = await readBody(req);
    if (action === 'bootstrap') {
      exact(value, []);
      const config = await db.transaction(tx => loadConfig(tx, id), {networkId:binding.networkId,actorId:binding.machineActorId});
      output(res, 200, {config:publicGiftConfig(config),session:issue(binding, origin)}); return true;
    }
    verify(req.headers['x-widget-session'], binding, origin);
    validateSpin(value);
    const key = req.headers['idempotency-key'];
    requireThat(typeof key === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(key), 'OPERATION_KEY_REQUIRED', 'Обновите форму', 422);
    const result = await execute(binding, {...value, networkId:binding.networkId, mode:'public_gift_wheel', widgetId:id}, `gift-wheel:${id}:${key}`, {db});
    if (result.body?.ok) {
      const gift = result.body.result?.gift;
      requireThat(gift && typeof gift === 'object' && ['code','prizeId','label','expiresAt','state','afterWinText'].every(k => typeof gift[k] === 'string'), 'WORKFLOW_RESULT_MISSING', 'Не удалось подтвердить результат', 502);
      output(res, result.status, {ok:true,gift:Object.fromEntries(['code','prizeId','label','expiresAt','state','afterWinText'].filter(k => gift[k] !== undefined).map(k => [k,gift[k]]))});
    } else {
      const rawCode = result.body?.error?.code;
      let code = rawCode === 'GIFT_ATTEMPTS_EXHAUSTED' ? 'GIFT_ATTEMPTS_EXCEEDED' : rawCode === 'GIFT_INPUT_INVALID' ? 'INVALID_PUBLIC_FIELDS' : rawCode;
      // A canonical 4xx rejection has rolled back business effects. Distinguish
      // that known outcome from an unavailable/unknown native result.
      if(result.status>=400&&result.status<500&&!safeMessages[code])code='GIFT_REJECTED';
      output(res, result.status, {ok:false,error:{code: safeMessages[code] ? code : 'GIFT_UNAVAILABLE',message:safeMessages[code] ?? 'Не удалось подтвердить результат. Повторите с теми же данными.'}});
    }
  } catch (error) {
    const f = failure(databaseError(error));
    const known = ['SESSION_REQUIRED','SESSION_EXPIRED','INVALID_PUBLIC_FIELDS','REQUEST_TOO_LARGE','INVALID_JSON','NOT_FOUND','METHOD_NOT_ALLOWED','ORIGIN_FORBIDDEN','CONTENT_TYPE','OPERATION_KEY_REQUIRED','WIDGET_NOT_FOUND','IDEMPOTENCY_CONFLICT'];
    const exposed = f.status < 500 && known.includes(f.error.code);
    output(res, f.status, {ok:false,error:{code:exposed ? f.error.code : 'GIFT_UNAVAILABLE',message:exposed ? f.error.message : 'Сервис временно недоступен. Повторите с теми же данными.'}});
  }
  return true;
}
