import fs from 'node:fs';
import path from 'node:path';
import {createHash, timingSafeEqual} from 'node:crypto';
import {ROOT, readRegistry} from '../domain/config.mjs';
import {requireThat} from '../domain/errors.mjs';
import {normalizeContact} from '../domain/crm/clients.mjs';
import {createNativeClient} from '../domain/access/native-client.mjs';
import {digest} from '../domain/store.mjs';
import {actorContext, authorizeReplay} from '../domain/access/auth.mjs';

const ID = /^\d+$/;
const FORM_ID = /^[a-zA-Z0-9_-]{3,100}$/;
const TOKEN = /^[a-zA-Z0-9_-]{32,128}$/;
const FIELD = /^[a-zA-Zа-яА-Я0-9_ -]{1,80}$/u;
const clients = new Map();

function equalSecret(actual, expected) {
  const a = Buffer.from(actual ?? ''), b = Buffer.from(expected ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function loadTildaConfig() {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(process.env.TILDA_FORMS_CONFIG ?? path.join(ROOT, '.runtime/tilda-forms.json'), 'utf8'));
  } catch {
    return null;
  }
  requireThat(config?.enabled === true && TOKEN.test(config.token ?? '') && ID.test(config.networkId ?? '') && ID.test(config.machineActorId ?? '') && config.forms && typeof config.forms === 'object' && !Array.isArray(config.forms), 'TILDA_CONFIGURATION', 'Приём заявок не настроен', 503);
  for (const [formId, form] of Object.entries(config.forms)) {
    requireThat(FORM_ID.test(formId) && ID.test(form?.sourceId ?? '') && (!form.branchId || ID.test(form.branchId)) && (!form.serviceId || ID.test(form.serviceId)) && form.fields && typeof form.fields === 'object' && !Array.isArray(form.fields), 'TILDA_CONFIGURATION', 'Настройка формы не завершена', 503);
    for (const name of Object.values(form.fields)) requireThat(FIELD.test(name), 'TILDA_CONFIGURATION', 'Некорректное поле формы', 503);
  }
  return config;
}

export function parseTildaForm(rawBody, contentType) {
  requireThat(contentType?.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded', 'CONTENT_TYPE', 'Ожидается форма Tilda', 415);
  requireThat(rawBody.length > 0 && rawBody.length <= 16384, 'REQUEST_TOO_LARGE', 'Некорректный размер формы', 413);
  const body = new URLSearchParams(rawBody.toString('utf8'));
  const fields = {};
  for (const [key, value] of body) {
    requireThat(!Object.hasOwn(fields, key) && key.length <= 80 && value.length <= 2000, 'INVALID_TILDA_FORM', 'Некорректные поля формы');
    fields[key] = value.trim();
  }
  requireThat(FORM_ID.test(fields.formid ?? '') && /^[\w:-]{3,120}$/.test(fields.tranid ?? ''), 'INVALID_TILDA_FORM', 'Отсутствует идентификатор заявки');
  return fields;
}

function value(fields, mapping, name, fallback) {
  return fields[mapping?.[name] ?? fallback] ?? '';
}

export function mapTildaLead(fields, config) {
  const form = config.forms[fields.formid];
  requireThat(form, 'TILDA_FORM_FORBIDDEN', 'Форма не подключена', 403);
  const name = value(fields, form.fields, 'name', 'Name').slice(0, 200);
  const phone = value(fields, form.fields, 'phone', 'Phone');
  const email = value(fields, form.fields, 'email', 'Email');
  const note = value(fields, form.fields, 'comment', 'Comments').slice(0, 1000);
  requireThat(phone || email, 'CONTACT_REQUIRED', 'Укажите телефон или почту');
  const contacts = [];
  if (phone) contacts.push({kind:'phone', value:normalizeContact('phone', phone), primary:true});
  if (email) contacts.push({kind:'email', value:normalizeContact('email', email), primary:!phone});
  const request = {
    networkId:config.networkId, sourceId:form.sourceId,
    ...(form.branchId ? {branchId:form.branchId} : {}),
    ...(form.serviceId ? {serviceId:form.serviceId} : {}),
    fullName:name || (phone || email), contacts,
    ...(note ? {note} : {}),
    origin:'integration', sourceSystem:'tilda',
    externalEventId:`${fields.formid}:${fields.tranid}`,
    evidence:{formId:fields.formid, transactionId:fields.tranid, inputDigest:digest({name,phone,email,note,utm:[fields.utm_source,fields.utm_medium,fields.utm_campaign,fields.utm_content,fields.utm_term]})},
  };
  for (const [key, target] of Object.entries({utm_source:'utmSource',utm_medium:'utmMedium',utm_campaign:'utmCampaign',utm_content:'utmContent',utm_term:'utmTerm'})) {
    if (fields[key]) request[target] = fields[key].slice(0, 200);
  }
  return request;
}

export async function resolveTildaClient(db, config, request) {
  const ids = await db.transaction(async tx => {
    const found = new Set();
    for (const contact of request.contacts) {
      const rows = await tx.list('client_contacts', {where:{kind:contact.kind, normalized_value:contact.value, active:'true'}, limit:3});
      requireThat(rows.length < 3, 'CONTACT_REVIEW_REQUIRED', 'Контакт требует проверки', 409);
      for (const row of rows) found.add(row.client_id);
    }
    return [...found];
  }, {actorId:config.machineActorId, networkId:config.networkId});
  requireThat(ids.length <= 1, 'CONTACT_REVIEW_REQUIRED', 'Контакты связаны с разными клиентами', 409);
  if (ids.length) {
    request.clientId = ids[0];
    delete request.contacts;
    delete request.fullName;
  }
  return request;
}

export async function dispatchTildaWorkflow(db, config, code, request, operationKey, {native}={}) {
  let client = native;
  if (!client) {
    client = clients.get(config.machineActorId);
    if (!client) {
      client = createNativeClient({file:'tilda-client.json'});
      clients.set(config.machineActorId, client);
    }
  }
  const flow = readRegistry().workflows[code];
  requireThat(flow?.workflowID, 'WORKFLOW_NOT_CONFIGURED', 'Приём заявок не настроен', 503);
  try {
    const execution = await client(`/automation/workflows/${flow.workflowID}/exec`, {method:'POST', body:{stepID:flow.stepID, input:{request:{'@type':'String','@value':JSON.stringify(request)}, operationKey:{'@type':'String','@value':operationKey}}, wait:true, async:false, trace:false}});
    const result = execution.results?.resultJSON?.['@value'];
    requireThat(typeof result === 'string', 'WORKFLOW_RESULT_MISSING', 'Результат заявки неизвестен; повторите с тем же идентификатором', 502);
    return {status:Number(execution.results?.statusCode?.['@value'] ?? 200), body:JSON.parse(result)};
  } catch (error) {
    const receipt = (await db.pool.query('SELECT network_id,operation_key,actor_id,command,request_hash,status,response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4 AND request_hash=$5', [config.networkId,operationKey,config.machineActorId,code,digest({code,request})])).rows[0];
    if (!receipt || !Number.isInteger(receipt.status) || typeof receipt.response?.ok !== 'boolean') throw error;
    await db.transaction(async tx => {const actor=await actorContext(tx,config.machineActorId,config.networkId); await authorizeReplay(tx,actor,request); await authorizeReplay(tx,actor,receipt.response);}, {actorId:config.machineActorId,networkId:config.networkId});
    return {status:receipt.status, body:receipt.response};
  }
}

export async function handleTildaForm(req, res, {db, config, dispatch=dispatchTildaWorkflow}={}) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!url.pathname.startsWith('/api/tilda/forms/')) return false;
  config ??= loadTildaConfig();
  requireThat(config && url.pathname.match(/^\/api\/tilda\/forms\/([a-zA-Z0-9_-]{32,128})$/) && !url.search && equalSecret(url.pathname.split('/').at(-1),config.token), 'NOT_FOUND', 'Маршрут не найден', 404);
  requireThat(req.method === 'POST', 'METHOD_NOT_ALLOWED', 'Метод недоступен', 405);
  const chunks=[];let size=0;
  for await (const chunk of req) {size+=chunk.length;requireThat(size<=16384,'REQUEST_TOO_LARGE','Слишком большой запрос',413);chunks.push(chunk);}
  const raw=Buffer.concat(chunks);
  if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()==='application/x-www-form-urlencoded'){
    const probe=new URLSearchParams(raw.toString('utf8'));
    if(probe.size===1&&probe.get('test')==='test'){
      res.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});
      res.end('ok');
      return true;
    }
  }
  const fields=parseTildaForm(raw,req.headers['content-type']);
  const request=await resolveTildaClient(db,config,mapTildaLead(fields,config));
  const eventHash=createHash('sha256').update(`${config.networkId}:${fields.formid}:${fields.tranid}`).digest('hex');
  if (!request.clientId) {
    const created=await dispatch(db,config,'WF-01',{networkId:config.networkId,fullName:request.fullName,contacts:request.contacts},`tilda-client:${eventHash}`);
    requireThat(created.body?.ok === true, created.body?.error?.code ?? 'TILDA_CLIENT_FAILED', created.body?.error?.message ?? 'Клиент не сохранён', created.status >= 400 ? created.status : 502);
    request.clientId=created.body.result?.client?.recordID;
    requireThat(ID.test(request.clientId ?? ''), 'TILDA_CLIENT_FAILED', 'Не удалось подтвердить клиента', 502);
    delete request.contacts;
    delete request.fullName;
  }
  const operationKey=`tilda:${eventHash}`;
  const outcome=await dispatch(db,config,'WF-02',request,operationKey);
  requireThat(outcome.body?.ok === true, outcome.body?.error?.code ?? 'TILDA_LEAD_FAILED', outcome.body?.error?.message ?? 'Заявка не сохранена', outcome.status >= 400 ? outcome.status : 502);
  res.writeHead(200, {'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});
  res.end('ok');
  return true;
}
