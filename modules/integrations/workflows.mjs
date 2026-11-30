import { latestOpenSipoutLead } from './sipout-cdr-routing.mjs';
import { scheduleSipOutRecording } from './sipout-recording.mjs';
import { applyWazzupEcho, applyWazzupMessageStatus } from './wazzup-message-events.mjs';
import {correlateAutomationReply} from '../domain/crm/lead-automation.mjs';
import { requireBranch, requireRecord } from '../domain/access/auth.mjs';
import { DomainError, requireThat, databaseError } from '../domain/errors.mjs';
import { normalizeContact, leadCreate, createMissedCallLead, balances } from '../domain/crm/clients.mjs';
import { applyIncomingLeadRules } from '../domain/crm/lead-message-rules.mjs';
import { IntegrationError, failureState } from './errors.mjs';
import { normalizeConnection } from './providers.mjs';
import { createRuntimeAdapterRegistry } from './runtime-adapters.mjs';
import { createPersistedIntegrationQueue, integrationTransaction } from './persistence.mjs';
import { validateEnvelope } from './schemas.mjs';
import { wazzupThreadAddress } from './wazzup.mjs';
import { linkExistingWazzupClient } from '../domain/crm/wazzup-manual-link.mjs';

const timestamp = () => new Date().toISOString();
const idOf = row => String(row.recordID ?? row.id);
const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''));
const registry = ctx => ctx.integrationAdapters ?? ctx.adapters ?? createRuntimeAdapterRegistry();
function queueFor(tx, actor, ctx) {
  return ctx.queue ?? createPersistedIntegrationQueue({ database: ctx.engine.db, adapters: registry(ctx), actorId: actor.id, networkId: tx.networkId });
}

export async function loadIntegrationConnection(tx, actor, connectionId) {
  const connection = await tx.get('integration_connections', connectionId);
  requireRecord(actor, connection);
  const provider = await tx.get('providers', connection.provider_id);
  requireRecord(actor, provider);
  requireThat(provider.active, 'INTEGRATION_NOT_CONFIGURED', 'Провайдер отключён', 503);
  return normalizeConnection({ ...connection, adapter_key: provider.adapter_key });
}

function connectionBranch(actor, connection, branchId) {
  requireBranch(actor, branchId);
  requireThat(!connection.branch_ids?.length || connection.branch_ids.includes(String(branchId)), 'INTEGRATION_BRANCH_FORBIDDEN', 'Подключение недоступно в этом филиале', 403);
}

function canUseConnectionBranch(actor, connection, branchId) {
  return ((actor.superuser || actor.access?.allBranches === true) || actor.branches?.includes(String(branchId)))
    && (!connection.branch_ids?.length || connection.branch_ids.includes(String(branchId)));
}

function canReadLead(actor, lead) {
  try {
    requireRecord(actor, lead);
    return true;
  } catch (error) {
    if (error instanceof DomainError && error.status === 403) return false;
    throw error;
  }
}

function requireConfigured(connection, ctx) {
  const adapter = registry(ctx).get(connection.adapter_key);
  const status = adapter.status(connection);
  requireThat(status.configured, 'INTEGRATION_NOT_CONFIGURED', 'Интеграция не настроена', 503, { connectionId: connection.id, missing: status.missing });
  return adapter;
}

function outgoingEnvelope(kind, payload, ctx) {
  return validateEnvelope({ version: 1, event_id: ctx.key, kind, occurred_at: timestamp(), payload: compact(payload) }, 'out');
}

export function renderMessageTemplate(template, variables = {}) {
  requireThat(template.active, 'MESSAGE_TEMPLATE_DISABLED', 'Шаблон выключен');
  const allowed = template.allowed_variables_json;
  requireThat(Array.isArray(allowed) && allowed.every(name => typeof name === 'string'), 'INVALID_TEMPLATE_CONFIGURATION', 'Не настроены переменные шаблона');
  requireThat(variables && typeof variables === 'object' && !Array.isArray(variables), 'INVALID_TEMPLATE_VARIABLES', 'Переменные должны быть объектом');
  for (const [key, value] of Object.entries(variables)) requireThat(allowed.includes(key) && typeof value === 'string' && value.length <= 1000, 'INVALID_TEMPLATE_VARIABLE', 'Переменная не разрешена в шаблоне', 422, { field: key });
  const result = template.text.replace(/{{\s*([\w.]+)\s*}}/g, (_, key) => {
    requireThat(allowed.includes(key) && Object.hasOwn(variables, key), 'MISSING_TEMPLATE_VARIABLE', 'Не заполнена переменная шаблона', 422, { field: key });
    return variables[key];
  });
  requireThat(!result.includes('{{') && !result.includes('}}'), 'INVALID_TEMPLATE_CONFIGURATION', 'Некорректная переменная шаблона');
  return result;
}

async function sendCommunication(tx, actor, request, ctx) {
  if (request.mode === 'wazzup_link_existing') return linkExistingWazzupClient(tx, actor, request, ctx);
  requireThat(['message', 'call'].includes(request.mode), 'COMMUNICATION_MODE_REQUIRED', 'Выберите сообщение или звонок');
  const connection = await loadIntegrationConnection(tx, actor, request.connectionId);
  connectionBranch(actor, connection, request.branchId);
  const client = await tx.get('clients', request.clientId);
  requireRecord(actor, client);
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна');
  const lead = request.leadId ? await tx.get('leads', request.leadId) : null;
  if (lead) {
    requireRecord(actor, lead);
    requireThat(lead.client_id === idOf(client), 'LEAD_CLIENT_MISMATCH', 'Заявка принадлежит другому клиенту', 409);
    if (request.mode === 'call') requireThat(String(lead.branch_id ?? '') === String(request.branchId), 'CALL_LEAD_BRANCH_MISMATCH', 'Заявка относится к другому филиалу', 409);
  }
  const contact = await tx.get('client_contacts', request.contactId);
  requireRecord(actor, contact);
  requireThat(contact.active && contact.client_id === idOf(client) && (!contact.provider_connection_id || contact.provider_connection_id === connection.id), 'CONTACT_SCOPE_MISMATCH', 'Контакт не принадлежит клиенту или подключению', 403);
  const adapter = requireConfigured(connection, ctx);
  const operation = request.mode === 'message' ? 'message.send' : 'call.start';
  requireThat(adapter.capabilities().operations.includes(operation), 'INTEGRATION_CAPABILITY_UNAVAILABLE', 'Подключение не поддерживает действие');
  if (request.mode === 'call') {
    requireThat(contact.kind === 'phone', 'PHONE_CONTACT_REQUIRED', 'Для звонка нужен телефон клиента');
    const employeeId = request.employeeId ?? actor.employeeId;
    requireThat(employeeId, 'EMPLOYEE_REQUIRED', 'Укажите сотрудника для звонка');
    requireRecord(actor, await tx.get('employees', employeeId));
    const envelope = outgoingEnvelope('call.start', { branch_id: String(request.branchId), client_id: idOf(client), lead_id: lead && idOf(lead), employee_id: String(employeeId), phone: contact.normalized_value, external_account_id: connection.external_account_id }, ctx);
    const result = await queueFor(tx, actor, ctx).enqueueOutbox(integrationTransaction(tx), { connection, envelope, operationKey: ctx.key, operationId: tx.operationId });
    return { state: 'queued', eventId: idOf(result.event), callId: null };
  }
  let thread;
  if(request.threadId)thread=await tx.get('communication_threads',request.threadId);
  else{
    requireThat(typeof request.channelCode==='string'&&connection.channel_codes_json.includes(request.channelCode),'INTEGRATION_CHANNEL_UNAVAILABLE','Выберите подключённый канал');
    const externalId=`contact:${idOf(contact)}:${request.channelCode}`;
    await tx.lock(`outgoing-thread:${connection.id}:${idOf(client)}:${request.channelCode}`);
    const existing=await tx.list('communication_threads',{where:{client_id:idOf(client),connection_id:connection.id,channel_code:request.channelCode},limit:2});
    requireThat(existing.length<=1,'THREAD_REQUIRED','Выберите диалог клиента',409);
    if (!existing[0] && connection.adapter_key === 'wazzup') requireThat(contact.kind === 'phone', 'PHONE_CONTACT_REQUIRED', 'Для начала нового диалога Wazzup нужен телефон');
    thread=existing[0]??await tx.create('communication_threads',{client_id:idOf(client),connection_id:connection.id,channel_code:request.channelCode,external_thread_id:externalId});
  }
  requireRecord(actor, thread);
  requireThat(thread.client_id === idOf(client) && thread.connection_id === connection.id, 'THREAD_SCOPE_MISMATCH', 'Диалог не принадлежит клиенту или подключению', 403);
  requireThat(connection.channel_codes_json.includes(thread.channel_code), 'INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал диалога не подключён');
  if (connection.adapter_key === 'wazzup' && String(thread.external_thread_id).startsWith('contact:')) {
    requireThat(contact.kind === 'phone' && thread.external_thread_id === `contact:${idOf(contact)}:${thread.channel_code}`, 'CONTACT_THREAD_MISMATCH', 'Контакт не соответствует начатому диалогу', 409);
  }
  let text = request.text;
  if (request.templateId) {
    requireThat(!request.text, 'MESSAGE_CONTENT_AMBIGUOUS', 'Выберите текст или шаблон');
    const template = await tx.get('message_templates', request.templateId);
    requireRecord(actor, template);
    requireThat(template.channel_codes_json.includes(thread.channel_code), 'MESSAGE_TEMPLATE_CHANNEL', 'Шаблон недоступен в выбранном канале');
    text = renderMessageTemplate(template, request.variables);
  }
  const attachments = request.attachmentIds ?? [];
  requireThat(Array.isArray(attachments) && attachments.every(fileId => client.files?.includes(String(fileId))), 'ATTACHMENT_FORBIDDEN', 'Вложение должно принадлежать карточке клиента', 403);
  const message = await tx.create('messages', compact({ thread_id: idOf(thread), client_id: idOf(client), employee_id: actor.employeeId, direction: 'out', text, attachments, occurred_at: timestamp(), state: 'queued', operation_id: tx.operationId }));
  const envelope = outgoingEnvelope('message.send', { message_id: idOf(message), thread_id: idOf(thread), external_thread_id: thread.external_thread_id, client_id: idOf(client), channel_code: thread.channel_code, recipient: contact.normalized_value, text, attachments: attachments.map(fileId => ({ file_id: String(fileId) })) }, ctx);
  const { event } = await queueFor(tx, actor, ctx).enqueueOutbox(integrationTransaction(tx), { connection, envelope, operationKey: ctx.key, operationId: tx.operationId, automationJobId: ctx.automationJobId });
  const updated = await tx.update('messages', idOf(message), { integration_event_id: idOf(event) });
  await tx.update('communication_threads',idOf(thread),{last_message_at:message.occurred_at});
  if(lead&&ctx.automationRecipientOrigin!=='client'){const current=await tx.get('leads',idOf(lead),{lock:true});const links=Array.isArray(current.communication_thread_ids)?current.communication_thread_ids:[];if(!links.includes(idOf(thread)))await tx.update('leads',idOf(lead),{communication_thread_ids:[...links,idOf(thread)]},{audit:true});}
  return { state: 'queued', message: updated, eventId: idOf(event) };
}

async function createPaymentLink(tx, actor, request, ctx) {
  requireThat(['new_sale', 'repayment', 'existing_product'].includes(request.purpose), 'PAYMENT_PURPOSE_REQUIRED', 'Укажите назначение платежа');
  const connection = await loadIntegrationConnection(tx, actor, request.connectionId);
  connectionBranch(actor, connection, request.branchId);
  requireConfigured(connection, ctx);
  requireThat(registry(ctx).get(connection.adapter_key).capabilities().operations.includes('payment.create'), 'INTEGRATION_CAPABILITY_UNAVAILABLE', 'Подключение не принимает оплаты');
  const client = await tx.get('clients', request.clientId);
  requireRecord(actor, client);
  const network = await tx.get('networks', tx.networkId);
  requireThat(request.currency === network.base_currency, 'PAYMENT_CURRENCY_MISMATCH', 'Валюта не соответствует валюте сети');
  requireThat(/^\d+$/.test(String(request.amountMinor)) && BigInt(request.amountMinor) > 0n && BigInt(request.amountMinor) <= BigInt(Number.MAX_SAFE_INTEGER), 'INVALID_AMOUNT', 'Укажите положительную сумму в копейках');
  await tx.lock(`client:${tx.networkId}:${idOf(client)}`);
  const sale = request.saleId ? await tx.get('sales', request.saleId) : null;
  if (sale) { requireRecord(actor, sale); requireThat(sale.client_id === idOf(client), 'PAYMENT_TARGET_MISMATCH', 'Продажа принадлежит другому клиенту'); }
  const visit = request.visitId ? await tx.get('visits', request.visitId) : null;
  if (visit) { requireRecord(actor, visit); requireThat(visit.client_id === idOf(client), 'PAYMENT_TARGET_MISMATCH', 'Визит принадлежит другому клиенту'); }
  if (request.purpose === 'repayment') {
    const debt = await balances(tx, idOf(client));
    requireThat(debt.outstanding > 0n && BigInt(request.amountMinor) <= debt.outstanding, 'PAYMENT_EXCEEDS_DEBT', 'Сумма превышает непогашенный остаток');
  } else if (request.purpose === 'existing_product') requireThat(sale?.state === 'posted', 'PAYMENT_SALE_REQUIRED', 'Для оплаты купленного продукта нужна проведённая продажа');
  else {
    requireThat(sale || visit, 'PAYMENT_TARGET_REQUIRED', 'Свяжите оплату с продажей или визитом');
    if (!sale || sale.state !== 'posted') {
      const { guardNewSale } = await import('../domain/finance/finance.mjs');
      await guardNewSale(tx, { clientId: idOf(client), branchId: request.branchId, policyId: request.policyId });
    }
  }
  let reservation;
  if (request.reservationId) {
    reservation = await tx.get('reservations', request.reservationId, { lock: true });
    requireRecord(actor, reservation);
    requireThat(visit && reservation.visit_id === idOf(visit) && reservation.state === 'held' && reservation.hold_expires_at > timestamp(), 'PAYMENT_RESERVATION_INVALID', 'Временная бронь недействительна');
  }
  const intent = await tx.create('payment_intents', compact({ client_id: idOf(client), sale_id: sale && idOf(sale), visit_id: visit && idOf(visit), connection_id: connection.id, purpose: request.purpose, amount_minor: String(request.amountMinor), currency: request.currency, state: 'created', reservation_id: reservation && idOf(reservation), operation_id: tx.operationId }));
  const envelope = outgoingEnvelope('payment.create', { payment_intent_id: idOf(intent), sale_id: sale && idOf(sale), visit_id: visit && idOf(visit), client_id: idOf(client), purpose: request.purpose, amount_minor: Number(request.amountMinor), currency: request.currency, description: request.description, return_url: request.returnUrl }, ctx);
  const { event } = await queueFor(tx, actor, ctx).enqueueOutbox(integrationTransaction(tx), { connection, envelope, operationKey: ctx.key, operationId: tx.operationId });
  return { state: 'queued', intent, eventId: idOf(event), confirmationUrl: null };
}

async function authenticatedEvent(tx, actor, id, expectedKind) {
  const event = await tx.get('integration_events', id, { lock: true });
  requireRecord(actor, event);
  requireThat(event.direction === 'in' && event.result_json?.queue?.authenticated === true, 'UNVERIFIED_INTEGRATION_EVENT', 'Событие не прошло проверку webhook', 403);
  const envelope = validateEnvelope(event.payload_json, 'in');
  requireThat(!expectedKind || envelope.kind === expectedKind, 'INTEGRATION_EVENT_KIND_MISMATCH', 'Неверный тип события');
  return { event, envelope };
}

async function originatingOutbox(tx, connectionId, kind, providerReference, operationKey, { optional = false } = {}) {
  const events = await tx.list('integration_events', { where: { connection_id: connectionId, direction: 'out', event_kind: kind }, limit: 100000 });
  // Only calls allow an absent correlation to use configured routing. A capped
  // scan cannot prove absence, so that fallback must fail closed.
  if (optional) requireThat(events.length < 100000, 'CALL_CORRELATION_INCOMPLETE', 'Поиск исходного вызова требует сверки', 409);
  const matches = events.filter(event => operationKey ? event.dedupe_key === operationKey : event.result_json?.receipt?.provider_reference === providerReference || event.result_json?.reconciliation?.provider_reference === providerReference);
  if (optional && !operationKey && matches.length === 0) return null;
  requireThat(matches.length === 1, 'INTEGRATION_OPERATION_UNRESOLVED', 'Не найдена однозначная исходная операция', 409);
  const found = matches[0];
  const reference = found.result_json?.receipt?.provider_reference ?? found.result_json?.reconciliation?.provider_reference;
  requireThat(!reference || reference === providerReference, 'INTEGRATION_REFERENCE_MISMATCH', 'Внешний идентификатор не совпадает с операцией');
  return found;
}

async function applyMessageEvent(tx, actor, event, envelope, connection) {
  const payload = envelope.payload;
  if (connection.adapter_key === 'wazzup' && envelope.kind === 'message.echo') return applyWazzupEcho(tx, actor, event, envelope, connection);
  if (connection.adapter_key === 'wazzup' && envelope.kind === 'message.status') return applyWazzupMessageStatus(tx, actor, event, envelope, connection);
  if (envelope.kind === 'message.status') {
    const outbox = await originatingOutbox(tx, connection.id, 'message.send', payload.provider_message_id, payload.operation_key);
    const message = await tx.get('messages', outbox.payload_json.payload.message_id, { lock: true });
    requireRecord(actor, message);
    const rank = { queued: 0, accepted: 0, sent: 1, failed: 1, delivered: 2, read: 3 };
    const newState = payload.state === 'accepted' ? 'queued' : payload.state;
    const state = rank[newState] >= rank[message.state] ? newState : message.state;
    const patch = { provider_message_id: payload.provider_message_id, state };
    if (state === payload.state && ['sent', 'delivered', 'read'].includes(state) && !message[`${state}_at`]) patch[`${state}_at`] = envelope.occurred_at;
    if (state === 'failed') patch.failure_code = payload.failure_code ?? 'PROVIDER_MESSAGE_FAILED';
    return { message: await tx.update('messages', idOf(message), patch) };
  }
  const typedWazzup = connection.adapter_key === 'wazzup';
  if (typedWazzup) requireThat(payload.sender_kind === 'phone' || payload.sender_kind === 'messenger', 'WAZZUP_SENDER_KIND_REQUIRED', 'Для события Wazzup нужен явный тип отправителя');
  const incomingAddress = typedWazzup ? wazzupThreadAddress(connection.settings_json, payload.external_thread_id) : null;
  if (typedWazzup) {
    requireThat(incomingAddress, 'INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал входящего диалога больше не разрешён');
    if (payload.sender_kind === 'messenger') requireThat(payload.sender === `wazzup:${incomingAddress.channelId}:${incomingAddress.chatId}`, 'INTEGRATION_SENDER_MISMATCH', 'Отправитель не соответствует входящему диалогу');
  }
  await tx.lock(`incoming-thread:${connection.id}:${payload.external_thread_id}`);
  const threads = await tx.list('communication_threads', { where: { connection_id: connection.id, external_thread_id: payload.external_thread_id }, limit: 2 });
  requireThat(threads.length <= 1, 'INTEGRATION_THREAD_DUPLICATE', 'Внешний диалог связан неоднозначно', 409);
  let thread = threads[0];
  let clientId = thread?.client_id;
  let createdLead;
  let selectedLead;
  let routingState;
  let routingCode;
  let requiresAttention = false;
  const defaults = connection.settings_json.business_defaults ?? {};

  if (!thread) {
    let normalizedSender = payload.sender, phone = payload.sender_kind === 'phone';
    if (payload.sender_kind) normalizedSender = normalizeContact(payload.sender_kind, payload.sender);
    else try { normalizedSender = normalizeContact('phone', payload.sender); phone = true; } catch { /* legacy adapter handles remain literal */ }
    const contactKind = phone ? 'phone' : 'messenger';
    await tx.lock(`contact:${tx.networkId}:${contactKind}:${normalizedSender}`);
    const contacts = (await tx.list('client_contacts', { where: { normalized_value: normalizedSender, active: 'true', ...(payload.sender_kind ? { kind: contactKind } : {}) } })).filter(contact => !contact.provider_connection_id || contact.provider_connection_id === connection.id);
    const clients = [...new Set(contacts.map(contact => contact.client_id))];
    requireThat(clients.length <= 1, 'INTEGRATION_CONTACT_REVIEW_REQUIRED', 'Контакт связан с несколькими клиентами', 409);
    clientId = clients[0];
    if (!clientId) {
      requireThat((phone || payload.sender_kind === 'messenger') && defaults.message_source_id && defaults.message_branch_id, 'INTEGRATION_CONTACT_REVIEW_REQUIRED', 'Настройте источник и филиал входящих заявок', 409);
      connectionBranch(actor, connection, defaults.message_branch_id);
      const result = await leadCreate(tx, actor, { ...compact({ fullName: payload.sender_name }), contacts: [{ kind: contactKind, value: normalizedSender, primary: true }], branchId: defaults.message_branch_id, sourceId: defaults.message_source_id, responsibleEmployeeId: defaults.message_assignee_employee_id || undefined, origin: 'integration', sourceSystem: connection.adapter_key, externalEventId: envelope.event_id, occurredAt: envelope.occurred_at, evidence: { integrationEventId: idOf(event) } });
      clientId = result.lead.client_id;
      createdLead = result.lead;
      if (payload.sender_kind === 'messenger') {
        const createdContacts = await tx.list('client_contacts', { where: { client_id: clientId, kind: 'messenger', normalized_value: normalizedSender, active: 'true' }, limit: 2 });
        requireThat(createdContacts.length === 1, 'INTEGRATION_CONTACT_REVIEW_REQUIRED', 'Контакт мессенджера создан неоднозначно', 409);
        await tx.update('client_contacts', idOf(createdContacts[0]), { provider_connection_id: connection.id }, { audit: true });
      }
    }
    const client = await tx.get('clients', clientId);
    requireRecord(actor, client);
    requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен');
    await tx.lock(`client:${tx.networkId}:${clientId}`);
    await tx.lock(`outgoing-thread:${connection.id}:${clientId}:${payload.channel_code}`);
    const mayAdoptPending = !typedWazzup || (phone && incomingAddress.channelId === connection.settings_json.external_channel_id.toLowerCase());
    const pending = mayAdoptPending ? (await tx.list('communication_threads', { where: { client_id: clientId, connection_id: connection.id, channel_code: payload.channel_code }, limit: 100 })).filter(t =>
      typedWazzup ? contacts.some(contact => contact.kind === 'phone' && t.external_thread_id === `contact:${idOf(contact)}:${payload.channel_code}`)
        : String(t.external_thread_id).startsWith('contact:')) : [];
    requireThat(pending.length <= 1, 'INTEGRATION_THREAD_DUPLICATE', 'Нельзя однозначно связать ответ клиента', 409);
    thread = pending[0] ? await tx.update('communication_threads', idOf(pending[0]), { external_thread_id: payload.external_thread_id }) : await tx.create('communication_threads', { client_id: clientId, connection_id: connection.id, channel_code: payload.channel_code, external_thread_id: payload.external_thread_id });
  } else {
    const client = await tx.get('clients', clientId);
    requireRecord(actor, client);
    requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен');
    await tx.lock(`client:${tx.networkId}:${clientId}`);
  }
  requireRecord(actor, thread);
  requireThat(thread.channel_code === payload.channel_code, 'INTEGRATION_CHANNEL_MISMATCH', 'Канал не соответствует диалогу');
  const existing = await tx.list('messages', { where: { thread_id: idOf(thread), provider_message_id: payload.provider_message_id }, limit: 1 });
  if (existing.length) return { message: existing[0], duplicate: true };
  const message = await tx.create('messages', compact({ thread_id: idOf(thread), client_id: thread.client_id, direction: 'in', text: payload.text, external_attachments_json: payload.attachments, occurred_at: envelope.occurred_at, provider_message_id: payload.provider_message_id, state: 'delivered', delivered_at: envelope.occurred_at, integration_event_id: idOf(event), operation_id: tx.operationId }));
  if (!thread.last_message_at || thread.last_message_at < envelope.occurred_at) await tx.update('communication_threads', idOf(thread), { last_message_at: envelope.occurred_at });

  await tx.query('SAVEPOINT automation_reply');
  let confirmation;
  try{confirmation=await correlateAutomationReply(tx,actor,message,thread);await tx.query('RELEASE SAVEPOINT automation_reply');}
  catch(error){await tx.query('ROLLBACK TO SAVEPOINT automation_reply');await tx.query('RELEASE SAVEPOINT automation_reply');confirmation={handled:true,requiresAttention:true,code:error.code??'AUTOMATION_REPLY_FAILED'};}
  if(confirmation.handled)return {message,thread,...confirmation};
  if (createdLead) selectedLead = createdLead;
  else {
    const open = [];
    const visibleOpen = [];
    const inaccessibleOpen = [];
    const linkedOpen = [];
    const linksForThread = idOf(thread);
    for (const candidate of await tx.list('leads', { where: { client_id: clientId }, limit: 100000 })) {
      const stage = await tx.get('lifecycle_states', candidate.stage_id);
      if (!stage?.active || stage.is_terminal || candidate.closed_at) continue;
      open.push(candidate);
      if (canReadLead(actor, candidate) && (!candidate.branch_id || canUseConnectionBranch(actor, connection, candidate.branch_id))) visibleOpen.push(candidate);
      else inaccessibleOpen.push(candidate);
      const candidateLinks = Array.isArray(candidate.communication_thread_ids) ? candidate.communication_thread_ids.map(String) : [];
      if (candidateLinks.includes(linksForThread)) linkedOpen.push(candidate);
    }
    if (linkedOpen.length === 1 && visibleOpen.some(lead => lead.recordID === linkedOpen[0].recordID)) selectedLead = linkedOpen[0];
    else if (linkedOpen.length > 1 || inaccessibleOpen.length > 0 || visibleOpen.length > 1) {
      requiresAttention = true;
      routingState = 'manual_review';
      routingCode = linkedOpen.length > 1 || visibleOpen.length > 1 ? 'AMBIGUOUS_OPEN_LEADS' : 'LEAD_BRANCH_FORBIDDEN';
    } else if (visibleOpen.length === 1) selectedLead = visibleOpen[0];
    else if (!open.length) {
      if (!defaults.message_source_id || !defaults.message_branch_id) {
        requiresAttention = true;
        routingState = 'needs_configuration';
        routingCode = 'INCOMING_LEAD_CONFIGURATION_REQUIRED';
      } else if (!canUseConnectionBranch(actor, connection, defaults.message_branch_id)) {
        requiresAttention = true;
        routingState = 'manual_review';
        routingCode = 'INTEGRATION_BRANCH_FORBIDDEN';
      } else {
        await tx.query('SAVEPOINT incoming_lead_creation');
        try {
          const result = await leadCreate(tx, actor, { clientId, branchId: defaults.message_branch_id, sourceId: defaults.message_source_id, responsibleEmployeeId: defaults.message_assignee_employee_id || undefined, origin: 'integration', sourceSystem: connection.adapter_key, externalEventId: envelope.event_id, occurredAt: envelope.occurred_at, evidence: { integrationEventId: idOf(event) } });
          selectedLead = result.lead;
          await tx.query('RELEASE SAVEPOINT incoming_lead_creation');
        } catch (error) {
          await tx.query('ROLLBACK TO SAVEPOINT incoming_lead_creation');
          await tx.query('RELEASE SAVEPOINT incoming_lead_creation');
          requiresAttention = true;
          routingState = 'manual_review';
          routingCode = error.code ?? 'INCOMING_LEAD_CREATION_FAILED';
        }
      }
    }
  }

  if (selectedLead) {
    const current = await tx.get('leads', idOf(selectedLead), { lock: true });
    const links = Array.isArray(current.communication_thread_ids) ? current.communication_thread_ids.map(String) : [];
    if (!links.includes(idOf(thread))) {
      selectedLead = await tx.update('leads', idOf(current), { communication_thread_ids: [...links, idOf(thread)] }, { audit: true });
    } else selectedLead = current;
    const rulesSavepoint = 'incoming_lead_rules';
    await tx.query(`SAVEPOINT ${rulesSavepoint}`);
    try {
      const applied = await applyIncomingLeadRules(tx, actor, selectedLead, message);
      await tx.query(`RELEASE SAVEPOINT ${rulesSavepoint}`);
      selectedLead = applied.lead ?? selectedLead;
      if (applied.requiresAttention) requiresAttention = true;
      if (applied.routingState) routingState = applied.routingState;
      if (applied.requiresAttention && !routingState) routingState = 'manual_review';
    } catch (error) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${rulesSavepoint}`);
      await tx.query(`RELEASE SAVEPOINT ${rulesSavepoint}`);
      requiresAttention = true;
      routingState = 'automation_failed';
      routingCode = error.code ?? 'INCOMING_LEAD_RULES_FAILED';
    }
  }

  return compact({ message, leadId: selectedLead && idOf(selectedLead), routingState, code: routingCode, requiresAttention: requiresAttention || undefined });
}

async function applyCallEvent(tx, actor, event, envelope, connection, ctx) {
  const payload = envelope.payload;
  await tx.lock(`call:${connection.id}:${payload.external_call_id}`);
  const existing = await tx.list('calls', { where: { connection_id: connection.id, external_call_id: payload.external_call_id }, limit: 2 });
  requireThat(existing.length <= 1, 'DUPLICATE_CALL', 'Нарушена уникальность звонка');
  const previous = existing[0];
  const defaults = connection.settings_json.business_defaults ?? {};
  // Internal capability, never set by runtime or accepted from provider/user input.
  const missedRouting = connection.adapter_key === 'sipout' && ctx.sipoutMissedCallLeadVerified === true;
  const matchedOutbox = await originatingOutbox(tx, connection.id, 'call.start', payload.external_call_id, payload.operation_key, { optional: true });
  const outbox = matchedOutbox ? await tx.get('integration_events', idOf(matchedOutbox), { lock: true }) : null;
  if (outbox) {
    const reference = outbox.result_json?.receipt?.provider_reference ?? outbox.result_json?.reconciliation?.provider_reference;
    requireThat(outbox.connection_id === connection.id && outbox.direction === 'out' && outbox.event_kind === 'call.start' && (!payload.operation_key || outbox.dedupe_key === payload.operation_key) && (!reference || reference === payload.external_call_id), 'CALL_CORRELATION_CHANGED', 'Исходная операция звонка изменилась', 409);
  }
  const isCdrEvent = event.result_json?.queue?.verified_source === 'sipout_cdr_v1';
  const cdrSource = connection.enabled && connection.adapter_key === 'sipout' &&
    event.result_json?.queue?.verified_source === 'sipout_cdr_v1' &&
    event.result_json?.queue?.verified_account_id === connection.external_account_id &&
    payload.external_account_id === connection.external_account_id &&
    (payload.state === 'completed' || (payload.direction === 'out' && payload.state === 'unanswered'));
  const verifiedBranch = event.result_json?.queue?.verified_branch_id;
  const networkConnection = !defaults.call_branch_id && !connection.branch_ids?.length;
  requireThat(!isCdrEvent || (cdrSource && (verifiedBranch
    ? verifiedBranch === defaults.call_branch_id
    : networkConnection)),
    'SIPOUT_CDR_SCOPE_CHANGED', 'Область источника звонка изменилась', 409);
  const cdrRouting = cdrSource && !outbox;
  const networkRouting = !outbox && networkConnection && (cdrRouting || (missedRouting && payload.direction === 'in'));
  const origin = outbox?.payload_json?.payload;
  // An exact outgoing link retains the branch of its originating operation.
  let branchId = outbox ? origin?.branch_id : networkRouting ? previous?.branch_id : defaults.call_branch_id;
  requireThat(branchId || networkRouting, 'CALL_BRANCH_REQUIRED', 'Не настроен филиал звонка', 409);
  if (branchId) connectionBranch(actor, connection, branchId);
  requireThat(!previous || networkRouting || previous.branch_id === branchId, 'CALL_BRANCH_MISMATCH', 'Событие меняет филиал звонка', 409);
  if (previous) requireRecord(actor, previous);
  requireThat(!origin || payload.direction === 'out', 'CALL_IDENTITY_MISMATCH', 'Корреляция исходящего вызова содержит другое направление', 409);
  let phone;
  if (payload.phone_raw) { try { phone = normalizeContact('phone', payload.phone_raw); } catch { /* unparseable and hidden numbers stay unlinked */ } }
  if (origin && payload.phone_raw) requireThat(phone === normalizeContact('phone', origin.phone), 'CALL_IDENTITY_MISMATCH', 'Корреляция исходящего вызова содержит другой номер', 409);
  let trustedOrigin = false;
  if (outbox) {
    const currentConnection = await tx.get('integration_connections', connection.id, { lock: true });
    requireRecord(actor, currentConnection);
    requireThat(currentConnection.provider_id === connection.provider_id && currentConnection.external_account_id === connection.external_account_id, 'CALL_ACCOUNT_MISMATCH', 'Подключение звонка изменилось', 409);
    connectionBranch(actor, normalizeConnection(currentConnection), branchId);
    const originalEnvelope = validateEnvelope(outbox.payload_json, 'out');
    requireThat(originalEnvelope.kind === 'call.start', 'CALL_ORIGIN_INVALID', 'Исходная операция не является звонком', 409);
    const verifiedAccount = event.result_json?.queue?.verified_account_id;
    requireThat(!origin?.external_account_id || origin.external_account_id === connection.external_account_id,
      'CALL_ACCOUNT_MISMATCH', 'Исходный аккаунт звонка изменён', 409);
    requireThat(!verifiedAccount || verifiedAccount === connection.external_account_id,
      'CALL_ACCOUNT_MISMATCH', 'Проверенный аккаунт события не совпадает', 409);
    requireThat(!payload.external_account_id || payload.external_account_id === connection.external_account_id,
      'CALL_ACCOUNT_MISMATCH', 'Аккаунт события не совпадает', 409);
    const receipt = outbox.result_json?.receipt;
    const reconciliation = outbox.result_json?.reconciliation;
    const receiptAccount = receipt?.verified_account_id ?? reconciliation?.verified_account_id;
    requireThat(!receiptAccount || receiptAccount === connection.external_account_id, 'CALL_ACCOUNT_MISMATCH', 'Проверенный аккаунт исходящей квитанции не совпадает', 409);
    const confirmedReference = outbox.state === 'done' && receiptAccount === connection.external_account_id && (
      (['accepted', 'pending'].includes(receipt?.status) && receipt.provider_reference === payload.external_call_id) ||
      (reconciliation?.outcome === 'applied' && reconciliation.provider_reference === payload.external_call_id));
    // A payload's account claim is not authentication. The inbox's verified
    // account proof must be set by a future provider-specific verifier.
    trustedOrigin = Boolean(confirmedReference && origin?.external_account_id && verifiedAccount &&
      origin.client_id && origin.branch_id && origin.phone);
  }
  if (missedRouting && !payload.phone_raw && previous?.phone_normalized) phone = previous.phone_normalized;
  // This path has no lead-external lock: call identity is the idempotency key.
  // Acquire contact before client and pipeline, matching clientSave's lock order.
  if (missedRouting && payload.direction === 'in' && payload.state === 'missed' && phone) await tx.lock(`contact:${tx.networkId}:phone:${phone}`);
  requireThat(!previous || (previous.direction === payload.direction && (!previous.phone_normalized || !phone || previous.phone_normalized === phone)), 'CALL_IDENTITY_MISMATCH', 'Фазы звонка содержат разные номер или направление', 409);
  requireThat(!(missedRouting && payload.direction === 'in' && payload.state === 'missed' && previous && !['ringing', 'missed'].includes(previous.provider_result)), 'CALL_MISSED_CONFLICT', 'Пропущенный звонок противоречит прежней фазе; нужна проверка', 409);
  requireThat(!(missedRouting && previous?.provider_result === 'missed' && !['missed', 'ringing'].includes(payload.state)), 'CALL_MISSED_CONFLICT', 'Новая фаза противоречит пропущенному звонку; нужна проверка', 409);
  if (missedRouting && previous?.provider_result === 'missed' && payload.state === 'ringing') return { call: previous, requiresAttention: !previous.client_id, recordingExternalId: null };
  const lookupPhone = trustedOrigin ? normalizeContact('phone', origin.phone) : phone;
  requireThat(!trustedOrigin || !previous?.phone_normalized || previous.phone_normalized === lookupPhone, 'CALL_IDENTITY_MISMATCH', 'Исходный номер отличается от сохранённого звонка', 409);
  if ((trustedOrigin || cdrRouting) && lookupPhone) await tx.lock(`contact:${tx.networkId}:phone:${lookupPhone}`);
  const contacts = lookupPhone ? await tx.list('client_contacts', { where: { kind: 'phone', normalized_value: lookupPhone, active: 'true' } }) : [];
  const clientIds = [...new Set(contacts.map(contact => contact.client_id))];
  const originReview = payload.direction === 'out' && !trustedOrigin && !cdrRouting;
  let clientId = previous?.client_id ?? (!originReview && clientIds.length === 1 ? clientIds[0] : undefined);
  let leadId = previous?.lead_id;
  let businessResult = originReview ? 'call_correlation_review' : clientId ? previous?.business_result ?? 'client_matched' : 'contact_review_required';
  if (trustedOrigin) {
    await tx.lock(`client:${tx.networkId}:${origin.client_id}`);
    const client = await tx.get('clients', origin.client_id, { lock: true });
    requireRecord(actor, client);
    requireThat(client.active && !client.merged_into_id, 'CALL_CLIENT_INACTIVE', 'Исходный клиент неактивен', 409);
    requireThat(clientIds.length <= 1 && (!clientIds.length || String(clientIds[0]) === String(origin.client_id)), 'CALL_CONTACT_AMBIGUOUS', 'Номер звонка связан с другим клиентом или неоднозначен', 409);
    requireThat(!previous?.client_id || String(previous.client_id) === String(origin.client_id), 'CALL_CLIENT_MISMATCH', 'Звонок уже связан с другим клиентом', 409);
    clientId = idOf(client);
    if (origin.lead_id) {
      const lead = await tx.get('leads', origin.lead_id, { lock: true });
      requireRecord(actor, lead);
      requireThat(String(lead.client_id) === clientId, 'CALL_LEAD_CLIENT_MISMATCH', 'Заявка относится к другому клиенту', 409);
      requireThat(String(lead.branch_id ?? '') === String(branchId), 'CALL_LEAD_BRANCH_MISMATCH', 'Заявка относится к другому филиалу', 409);
      requireThat(!previous?.lead_id || String(previous.lead_id) === idOf(lead), 'CALL_LEAD_MISMATCH', 'Звонок уже связан с другой заявкой', 409);
      leadId = idOf(lead);
    } else requireThat(!previous?.lead_id, 'CALL_LEAD_MISMATCH', 'Звонок уже связан с заявкой вне исходной операции', 409);
    businessResult = previous?.business_result ?? 'client_matched';
  }

  const cdrDecisionSaved = ['cdr_latest_open_lead', 'cdr_deal_review'].includes(previous?.business_result);
  if (cdrRouting && !leadId && !cdrDecisionSaved && clientId &&
      clientIds.length === 1 && String(clientIds[0]) === String(clientId)) {
    const lead = await latestOpenSipoutLead(tx, actor, { clientId, branchId, startedAt: previous?.started_at ?? payload.started_at });
    leadId = lead?.recordID;
    if (lead && networkRouting && !previous?.branch_id) branchId = lead.branch_id;
    businessResult = leadId ? 'cdr_latest_open_lead' : 'cdr_deal_review';
  }

  if (cdrRouting && !leadId) businessResult = 'cdr_deal_review';

  const confirmedMissed = missedRouting && payload.direction === 'in' && payload.state === 'missed' &&
    (!previous || ['ringing', 'missed'].includes(previous.provider_result));
  if (!originReview && confirmedMissed && !clientId && phone && clientIds.length === 0 && defaults.call_source_id) {
    const created = await createMissedCallLead(tx, actor, { contacts: [{ kind: 'phone', value: phone, primary: true }], branchId, sourceId: defaults.call_source_id, origin: 'integration', sourceSystem: connection.adapter_key, pipelineCode: 'primary', evidence: { integrationEventId: idOf(event) } });
    clientId = created.lead.client_id; leadId = idOf(created.lead); businessResult = 'lead_created';
  } else if (!cdrSource && !originReview && !outbox && !(missedRouting && payload.direction === 'in' && ['ringing', 'missed'].includes(payload.state)) && !clientId && phone && clientIds.length === 0 && defaults.call_source_id) {
    const created = await leadCreate(tx, actor, { contacts: [{ kind: 'phone', value: phone, primary: true }], branchId, sourceId: defaults.call_source_id, responsibleEmployeeId: defaults.call_assignee_employee_id || undefined, origin: 'integration', sourceSystem: connection.adapter_key, externalEventId: envelope.event_id, evidence: { integrationEventId: idOf(event) } });
    clientId = created.lead.client_id; leadId = idOf(created.lead); businessResult = 'lead_created';
  }
  let employeeId = previous?.employee_id;
  if (payload.employee_external_id) {
    const matches = await tx.list('external_ids', { where: { source_system: connection.adapter_key, source_tenant: connection.external_account_id, entity_kind: 'employee', external_id: payload.employee_external_id }, limit: 2 });
    requireThat(matches.length <= 1, 'CALL_EMPLOYEE_AMBIGUOUS', 'Неоднозначное сопоставление сотрудника звонка', 409);
    if (matches.length === 1) {
      requireThat(matches[0].target_module === 'employees', 'CALL_EMPLOYEE_MAPPING_INVALID', 'Неверное сопоставление сотрудника звонка', 409);
      const employee = await tx.get('employees', matches[0].target_record_id);
      requireRecord(actor, employee);
      employeeId = idOf(employee);
    }
  }
  if (networkRouting) {
    if (branchId) connectionBranch(actor, connection, branchId);
    else requireRecord(actor, { module: 'calls', network_id: tx.networkId });
  }
  const rank = { ringing: 0, unanswered: 1, answered: 2, missed: 3, failed: 3, completed: 4 };
  requireThat(!previous || (previous.direction === payload.direction && (!previous.phone_normalized || !phone || previous.phone_normalized === phone)), 'CALL_IDENTITY_MISMATCH', 'Фазы звонка содержат разные номер или направление', 409);
  const state = previous && (rank[previous.provider_result] ?? -1) > rank[payload.state] ? previous.provider_result : payload.state;
  const duration = payload.duration_seconds === undefined ? previous?.duration_seconds : previous?.duration_seconds == null ? payload.duration_seconds : Math.max(Number(previous.duration_seconds), payload.duration_seconds);
  const patch = compact({ branch_id: branchId, connection_id: connection.id, external_call_id: payload.external_call_id, client_id: clientId, lead_id: leadId, employee_id: employeeId, direction: payload.direction, phone_raw: payload.phone_raw, phone_normalized: phone, started_at: previous?.started_at ?? payload.started_at, duration_seconds: duration, provider_result: state, business_result: businessResult, operation_id: previous?.operation_id ?? tx.operationId });
  const call = previous ? await tx.update('calls', idOf(previous), patch) : await tx.create('calls', patch);
  await scheduleSipOutRecording(tx, actor, { call, connection, event, payload, queue: () => queueFor(tx, actor, ctx) });
  return { call, requiresAttention: originReview || !clientId || (cdrSource && !leadId), recordingExternalId: payload.recording_external_id ?? null };
}

async function applyPaymentEvent(tx, actor, event, envelope, connection, ctx) {
  const payload = envelope.payload;
  const outbox = await originatingOutbox(tx, connection.id, 'payment.create', payload.provider_payment_id, payload.operation_key);
  const intent = await tx.get('payment_intents', outbox.payload_json.payload.payment_intent_id, { lock: true });
  requireRecord(actor, intent);
  requireThat(intent.connection_id === connection.id && BigInt(intent.amount_minor) === BigInt(payload.amount_minor) && intent.currency === payload.currency && payload.external_account_id === connection.external_account_id, 'PAYMENT_VERIFICATION_MISMATCH', 'Сумма, валюта, назначение или аккаунт платежа не совпадают', 409);
  if (intent.state === 'paid' || intent.money_movement_id) return { intent, duplicate: true };
  if (['cancelled', 'expired'].includes(intent.state)) return payload.state === 'succeeded' ? { intent: await tx.update('payment_intents', idOf(intent), { state: 'unknown', provider_payment_id: payload.provider_payment_id }), requiresAttention: true, reason: 'PAYMENT_AFTER_INTENT_CLOSED' } : { intent, ignored: true };
  if (payload.state !== 'succeeded') return { intent: await tx.update('payment_intents', idOf(intent), { provider_payment_id: payload.provider_payment_id, state: payload.state === 'cancelled' ? 'cancelled' : 'pending' }) };
  if (intent.reservation_id) {
    const reservation = await tx.get('reservations', intent.reservation_id, { lock: true });
    if (!['held', 'confirmed'].includes(reservation.state) || (reservation.state === 'held' && reservation.hold_expires_at <= timestamp())) return { intent: await tx.update('payment_intents', idOf(intent), { state: 'unknown', provider_payment_id: payload.provider_payment_id }), requiresAttention: true, reason: 'PAYMENT_AFTER_RESERVATION_LOST' };
  }
  const defaults = connection.settings_json.business_defaults ?? {};
  requireThat(defaults.cash_account_id && defaults.income_category_id, 'INTEGRATION_NOT_CONFIGURED', 'Не настроены касса и статья для платежей провайдера', 503);
  const prior = await tx.list('money_movements', { where: { provider_connection_id: connection.id, provider_payment_id: payload.provider_payment_id }, limit: 2 });
  if (prior.length) {
    requireThat(prior.length === 1 && prior[0].payment_intent_id === idOf(intent) && prior[0].client_id === intent.client_id && BigInt(prior[0].amount_minor) === BigInt(intent.amount_minor), 'PROVIDER_PAYMENT_SCOPE_MISMATCH', 'Внешний платёж уже связан с другой операцией', 409);
    requireRecord(actor, prior[0]);
    return { duplicate: true, intent: await tx.update('payment_intents', idOf(intent), { state: 'paid', money_movement_id: idOf(prior[0]), provider_payment_id: payload.provider_payment_id }) };
  }
  const { postPayment } = await import('../domain/finance/finance.mjs');
  const payment = await postPayment(tx, actor, compact({ clientId: intent.client_id, cashAccountId: defaults.cash_account_id, categoryId: defaults.income_category_id, amountMinor: String(payload.amount_minor), occurredAt: envelope.occurred_at, saleId: intent.sale_id, visitId: intent.visit_id, paymentIntentId: idOf(intent), connectionId: connection.id, providerPaymentId: payload.provider_payment_id }));
  return { payment, intent: await tx.update('payment_intents', idOf(intent), { state: 'paid', money_movement_id: idOf(payment.movement), provider_payment_id: payload.provider_payment_id }) };
}

async function applyAnalysisEvent(tx, actor, event, envelope, connection) {
  const payload = envelope.payload;
  const outbox = await originatingOutbox(tx, connection.id, 'analysis.submit', payload.external_analysis_id, payload.operation_key);
  requireThat(outbox.payload_json.payload.call_id === payload.call_id, 'ANALYSIS_CALL_MISMATCH', 'Разбор относится к другому звонку');
  const call = await tx.get('calls', payload.call_id);
  requireRecord(actor, call);
  connectionBranch(actor, connection, call.branch_id);
  const existing = await tx.list('call_analyses', { where: { connection_id: connection.id, external_analysis_id: payload.external_analysis_id }, limit: 2 });
  requireThat(existing.length <= 1, 'DUPLICATE_ANALYSIS', 'Нарушена уникальность разбора');
  if (existing[0]) {
    requireRecord(actor, existing[0]);
    requireThat(existing[0].call_id === idOf(call), 'ANALYSIS_CALL_MISMATCH', 'Разбор уже связан с другим звонком', 409);
  }
  if (existing[0]?.state === 'succeeded') return { analysis: existing[0], duplicate: true };
  const fields = compact({ call_id: idOf(call), connection_id: connection.id, external_analysis_id: payload.external_analysis_id, state: payload.state, transcript_json: payload.transcript, script_version: payload.script_version, scores_json: payload.scores, summary: payload.summary, analyzed_at: envelope.occurred_at, error_code: payload.error_code });
  return { analysis: existing.length ? await tx.update('call_analyses', idOf(existing[0]), fields) : await tx.create('call_analyses', fields) };
}

async function acknowledgeApprovedRefund(tx, actor, event, envelope, connection) {
  const payload = envelope.payload;
  const refund = await tx.get('refunds', payload.refund_id, { lock: true });
  requireRecord(actor, refund);
  requireThat(refund.state === 'posted' && refund.approved_by && refund.approved_at && refund.money_movement_id, 'REFUND_NOT_APPROVED', 'Webhook не относится к проведённому разрешённому возврату', 409);
  const network = await tx.get('networks', tx.networkId);
  requireThat(payload.external_account_id === connection.external_account_id && payload.currency === network.base_currency && BigInt(payload.amount_minor) === BigInt(refund.refund_minor), 'REFUND_VERIFICATION_MISMATCH', 'Реквизиты внешнего возврата не совпадают с разрешённым возвратом', 409);
  const payments = await tx.list('money_movements', { where: { provider_connection_id: connection.id, provider_payment_id: payload.provider_payment_id }, limit: 2 });
  requireThat(payments.length === 1 && payments[0].kind === 'receipt' && payments[0].state === 'posted' && payments[0].client_id === refund.client_id && BigInt(payments[0].amount_minor) >= BigInt(payload.amount_minor), 'REFUND_PAYMENT_MISMATCH', 'Не найден соответствующий исходный платёж', 409);
  const payment = payments[0];
  requireRecord(actor, payment);
  let sameSale = payment.sale_id === refund.sale_id;
  if (!sameSale) {
    const saleItemIds = new Set((await tx.list('sale_items', { where: { sale_id: refund.sale_id } })).map(idOf));
    const receivables = await tx.list('receivables', { where: { client_id: refund.client_id }, limit: 100000 });
    const targetIds = new Set(receivables.filter(row => saleItemIds.has(row.sale_item_id)).map(idOf));
    const allocations = await tx.list('payment_allocations', { where: { money_movement_id: idOf(payment) }, limit: 100000 });
    // The approved local refund has already reversed its allocations. Match
    // those reversal facts instead of using the now-reduced current balance.
    const allocated = allocations.filter(row => targetIds.has(row.receivable_id) && row.reverses_id && row.operation_id === refund.operation_id).reduce((sum, row) => sum + BigInt(row.amount_minor), 0n);
    sameSale = allocated >= BigInt(payload.amount_minor);
  }
  requireThat(sameSale, 'REFUND_PAYMENT_MISMATCH', 'Исходный платёж не относится к продаже возврата', 409);
  const reversal = await tx.get('money_movements', refund.money_movement_id);
  requireRecord(actor, reversal);
  requireThat(reversal.kind === 'refund' && reversal.state === 'posted' && reversal.client_id === refund.client_id && reversal.sale_id === refund.sale_id && BigInt(reversal.amount_minor) === BigInt(refund.refund_minor), 'REFUND_LEDGER_MISMATCH', 'Возврат не совпадает с проведённым денежным движением', 409);
  await tx.lock(`provider-refund:${connection.id}:${payload.provider_refund_id}`);
  const where = { source_system: connection.adapter_key, source_tenant: connection.external_account_id, entity_kind: 'refund', external_id: payload.provider_refund_id };
  const prior = await tx.list('external_ids', { where, limit: 2 });
  if (prior.length) {
    requireThat(prior.length === 1 && prior[0].target_module === 'refunds' && prior[0].target_record_id === idOf(refund), 'REFUND_REFERENCE_MISMATCH', 'Внешний возврат уже связан с другой операцией', 409);
    return { refundId: idOf(refund), acknowledged: true, duplicate: true, externalStatus: 'succeeded', ledgerChanged: false };
  }
  if (payload.state !== 'succeeded') return { refundId: idOf(refund), acknowledged: false, requiresAttention: true, reason: 'EXTERNAL_REFUND_NOT_CONFIRMED', externalStatus: payload.state, ledgerChanged: false };
  await tx.create('external_ids', { ...where, target_module: 'refunds', target_record_id: idOf(refund) });
  return { refundId: idOf(refund), acknowledged: true, externalStatus: 'succeeded', providerRefundId: payload.provider_refund_id, ledgerChanged: false };
}

export async function processAuthenticatedInbox(tx, actor, eventId, ctx = {}, expectedKind) {
  const { event, envelope } = await authenticatedEvent(tx, actor, eventId, expectedKind);
  const connection = await loadIntegrationConnection(tx, actor, event.connection_id);
  if (envelope.kind.startsWith('message.')) return applyMessageEvent(tx, actor, event, envelope, connection);
  if (envelope.kind === 'call.updated') return applyCallEvent(tx, actor, event, envelope, connection, ctx);
  if (envelope.kind === 'payment.status') return applyPaymentEvent(tx, actor, event, envelope, connection, ctx);
  if (envelope.kind === 'analysis.completed') return applyAnalysisEvent(tx, actor, event, envelope, connection);
  requireThat(envelope.kind === 'refund.status', 'INTEGRATION_EVENT_HANDLER_NOT_CONFIGURED', 'Обработчик события не настроен', 503);
  return acknowledgeApprovedRefund(tx, actor, event, envelope, connection);
}

async function processEventWorkflow(tx, actor, request, ctx, expectedKind) {
  requireThat(!request.envelope && !request.payload && !request.event, 'UNVERIFIED_INTEGRATION_EVENT', 'Передайте идентификатор сохранённого проверенного события', 403);
  const { event } = await authenticatedEvent(tx, actor, request.eventId, expectedKind);
  if (event.state === 'done') {
    const result = event.result_json?.business_result ?? {};
    if (event.event_kind === 'call.updated' || event.event_kind === 'analysis.completed') {
      const callId = event.event_kind === 'call.updated' ? result.call?.recordID : result.analysis?.call_id;
      requireThat(callId, 'CALL_SCOPE_UNRESOLVED', 'Не определена область результата звонка', 409);
      const call = await tx.get('calls', callId);
      requireRecord(actor, call);
      const connection = await loadIntegrationConnection(tx, actor, call.connection_id);
      connectionBranch(actor, connection, call.branch_id);
      if (event.event_kind === 'analysis.completed') {
        const analysis = await tx.get('call_analyses', result.analysis.recordID);
        requireRecord(actor, analysis);
        requireThat(analysis.call_id === callId, 'ANALYSIS_CALL_MISMATCH', 'Разбор уже связан с другим звонком', 409);
        const analysisConnection = await loadIntegrationConnection(tx, actor, event.connection_id);
        connectionBranch(actor, analysisConnection, call.branch_id);
      }
    }
    return { duplicate: true, result };
  }
  requireThat(['pending', 'retry'].includes(event.state), 'INTEGRATION_EVENT_BUSY', 'Событие уже обрабатывается или требует сверки', 409);
  requireThat(!event.next_attempt_at || Date.parse(event.next_attempt_at) <= Date.now(), 'INTEGRATION_EVENT_NOT_DUE', 'Время повторной обработки ещё не наступило', 409);
  const configuredMax = Number(event.result_json?.queue?.max_attempts ?? 5);
  const maxAttempts = Number.isSafeInteger(configuredMax) && configuredMax > 0 && configuredMax <= 100 ? configuredMax : 5;
  const previousAttempts = Number(event.attempts ?? 0);
  requireThat(Number.isSafeInteger(previousAttempts) && previousAttempts >= 0, 'INTEGRATION_ATTEMPTS_INVALID', 'Некорректный счётчик попыток');
  const attempts = previousAttempts >= maxAttempts ? previousAttempts : previousAttempts + 1;
  const saveFailure = async error => {
    const failure = failureState(databaseError(error), { external: false });
    const retry = failure.retryable && attempts < maxAttempts;
    const state = retry ? 'retry' : 'failed';
    const nextAttemptAt = retry ? new Date(Date.now() + Math.min(300000, 1000 * 2 ** Math.min(attempts - 1, 30))).toISOString() : null;
    const queue = { ...event.result_json?.queue, max_attempts: maxAttempts, lease_token: null, worker_id: null, phase: 'execute', finished_at: timestamp() };
    await tx.update('integration_events', idOf(event), { state, attempts, lease_until: null, next_attempt_at: nextAttemptAt, error_code: failure.code, result_json: { ...event.result_json, queue } });
    // The operation successfully recorded a failed/retryable inbox attempt.
    // Throwing here would roll this state back and permanently cache the error
    // under worker's unchanged inbox:<id>:<attempts+1> operation key.
    return { processed: false, eventId: idOf(event), state, errorCode: failure.code, nextAttemptAt, requiresAttention: !retry };
  };
  if (previousAttempts >= maxAttempts) return saveFailure(new DomainError('ATTEMPTS_EXHAUSTED', 'Достигнут предел попыток', 409));
  await tx.query('SAVEPOINT integration_inbox_effects');
  try {
    const result = await processAuthenticatedInbox(tx, actor, idOf(event), ctx, expectedKind);
    await tx.update('integration_events', idOf(event), { state: 'done', attempts, lease_until: null, next_attempt_at: null, error_code: '', result_json: { ...event.result_json, business_result: result } });
    await tx.query('RELEASE SAVEPOINT integration_inbox_effects');
    return result;
  } catch (error) {
    // Database-only effects are rolled back before durable failure state is saved.
    await tx.query('ROLLBACK TO SAVEPOINT integration_inbox_effects');
    await tx.query('RELEASE SAVEPOINT integration_inbox_effects');
    return saveFailure(error);
  }
}

async function eventWorkflow(tx, actor, request, ctx) {
  if (request.action === 'check') {
    const connection = await loadIntegrationConnection(tx, actor, request.connectionId);
    const status = registry(ctx).get(connection.adapter_key).status(connection);
    await tx.update('integration_connections', connection.id, { last_checked_at: timestamp(), last_status_json: status });
    return status;
  }
  return processEventWorkflow(tx, actor, request, ctx);
}

async function analysisWorkflow(tx, actor, request, ctx) {
  if (request.eventId) return processEventWorkflow(tx, actor, request, ctx, 'analysis.completed');
  const call = await tx.get('calls', request.callId);
  requireRecord(actor, call);
  requireThat(call.recording_file, 'CALL_RECORDING_REQUIRED', 'Нужна сохранённая запись звонка');
  const connection = await loadIntegrationConnection(tx, actor, request.connectionId);
  connectionBranch(actor, connection, call.branch_id);
  requireConfigured(connection, ctx);
  requireThat(registry(ctx).get(connection.adapter_key).capabilities().operations.includes('analysis.submit'), 'INTEGRATION_CAPABILITY_UNAVAILABLE', 'Подключение не поддерживает разбор');
  const envelope = outgoingEnvelope('analysis.submit', { call_id: idOf(call), recording_file_id: call.recording_file, script_version: request.scriptVersion }, ctx);
  const { event } = await queueFor(tx, actor, ctx).enqueueOutbox(integrationTransaction(tx), { connection, envelope, operationKey: ctx.key, operationId: tx.operationId });
  return { state: 'queued', eventId: idOf(event), callId: idOf(call), analysisId: null };
}

/** Persist the provider's acceptance and payment URL atomically with outbox done. */
export async function applyProviderReceipt(tx, receipt, event) {
  const payload = event.payload_json.payload;
  if (event.event_kind === 'payment.create') {
    const intent = await tx.get('payment_intents', payload.payment_intent_id, { lock: true });
    requireThat(intent.network_id === event.network_id && intent.connection_id === event.connection_id, 'PAYMENT_SCOPE_MISMATCH', 'Квитанция относится к другому подключению');
    if (!['paid', 'cancelled', 'expired'].includes(intent.state)) await tx.update('payment_intents', idOf(intent), { state: 'pending', provider_payment_id: receipt.provider_reference, confirmation_url: receipt.confirmation_url, expires_at: receipt.expires_at });
  } else if (event.event_kind === 'message.send' && payload.message_id) {
    const message = await tx.get('messages', payload.message_id, { lock: true });
    requireThat(message.network_id === event.network_id && message.integration_event_id === idOf(event), 'MESSAGE_SCOPE_MISMATCH', 'Квитанция относится к другому сообщению');
    await tx.update('messages', idOf(message), { provider_message_id: receipt.provider_reference });
  }
}

const wrap = handler => async (...args) => {
  try { return await handler(...args); } catch (error) { if (error instanceof IntegrationError) throw new DomainError(error.code, error.message, error.code === 'INTEGRATION_NOT_CONFIGURED' ? 503 : 422, error.details); throw error; }
};
export const integrationHandlers = Object.freeze({
  'WF-17': wrap(eventWorkflow),
  'WF-18': wrap(sendCommunication),
  'WF-19': wrap(createPaymentLink),
  'WF-20': wrap((tx, actor, request, ctx) => processEventWorkflow(tx, actor, request, ctx, 'call.updated')),
  'WF-21': wrap(analysisWorkflow),
});
export const handlers = integrationHandlers;
