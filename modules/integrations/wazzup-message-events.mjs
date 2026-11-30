import { requireRecord } from '../domain/access/auth.mjs';
import { DomainError, requireThat } from '../domain/errors.mjs';
import { normalizeContact } from '../domain/crm/clients.mjs';
import { normalizeConnection } from './providers.mjs';
import { wazzupThreadAddress } from './wazzup.mjs';

const idOf = row => String(row.recordID ?? row.id);
const rank = { queued: 0, accepted: 0, sent: 1, failed: 1, delivered: 2, read: 3 };
const SCAN_LIMIT = 100000;
const unresolved = condition => requireThat(condition, 'INTEGRATION_OPERATION_UNRESOLVED', 'Не найдена однозначная исходная операция; нужна повторная сверка', 409);

async function currentConnection(tx, actor, event, connection) {
  requireRecord(actor, await tx.get('networks', tx.networkId));
  requireRecord(actor, event);
  const current = await tx.get('integration_connections', connection.id ?? idOf(connection));
  requireRecord(actor, current);
  requireThat(idOf(current) === String(event.connection_id), 'INTEGRATION_CONNECTION_MISMATCH', 'Событие относится к другому подключению', 403);
  // The caller has resolved the provider adapter. Routing settings are re-read
  // here so a removed channel cannot be revived by an earlier connection object.
  return normalizeConnection({ ...current, adapter_key: connection.adapter_key });
}

async function checkedThread(tx, actor, thread, connection) {
  requireRecord(actor, thread);
  requireThat(thread.connection_id === connection.id, 'THREAD_SCOPE_MISMATCH', 'Диалог относится к другому подключению', 403);
  requireThat(connection.channel_codes_json.includes(thread.channel_code), 'INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал диалога больше не подключён');
  const client = await tx.get('clients', thread.client_id);
  requireRecord(actor, client);
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен');
  return client;
}

async function matchingOutbox(tx, actor, connection, payload) {
  const events = await tx.list('integration_events', { where: { connection_id: connection.id, direction: 'out', event_kind: 'message.send' }, limit: SCAN_LIMIT });
  // A truncated scan never proves that this message originated outside CRM.
  unresolved(events.length < SCAN_LIMIT);
  const matches = events.filter(row => payload.operation_key ? row.dedupe_key === payload.operation_key
    : row.result_json?.receipt?.provider_reference === payload.provider_message_id || row.result_json?.reconciliation?.provider_reference === payload.provider_message_id);
  unresolved(matches.length <= 1);
  if (payload.operation_key) unresolved(matches.length === 1);
  const outbox = matches[0];
  if (outbox) {
    requireRecord(actor, outbox);
    const reference = outbox.result_json?.receipt?.provider_reference ?? outbox.result_json?.reconciliation?.provider_reference;
    requireThat(!reference || reference === payload.provider_message_id, 'INTEGRATION_REFERENCE_MISMATCH', 'Внешний идентификатор не совпадает с операцией');
  }
  return { outbox, events };
}

async function matchingMessage(tx, actor, connection, providerId) {
  const candidates = await tx.list('messages', { where: { provider_message_id: providerId }, limit: SCAN_LIMIT });
  unresolved(candidates.length < SCAN_LIMIT);
  const matches = [];
  for (const message of candidates) {
    // list is network scoped. Never accept an ID merely because its provider ID
    // matches: the actual thread must belong to this provider connection.
    const thread = await tx.get('communication_threads', message.thread_id);
    if (thread.connection_id !== connection.id) continue;
    requireRecord(actor, message);
    await checkedThread(tx, actor, thread, connection);
    requireThat(message.client_id === thread.client_id && message.direction === 'out', 'MESSAGE_SCOPE_MISMATCH', 'Сообщение не соответствует исходящему диалогу', 403);
    matches.push({ message, thread });
  }
  unresolved(matches.length <= 1);
  return matches[0];
}

async function outboxMessage(tx, actor, connection, outbox) {
  const payload = outbox.payload_json?.payload;
  unresolved(payload?.message_id && payload?.thread_id && payload?.client_id);
  const message = await tx.get('messages', payload.message_id);
  requireRecord(actor, message);
  const thread = await tx.get('communication_threads', message.thread_id);
  await checkedThread(tx, actor, thread, connection);
  requireThat(message.thread_id === payload.thread_id && message.client_id === payload.client_id && message.client_id === thread.client_id
    && message.direction === 'out' && message.integration_event_id === idOf(outbox), 'MESSAGE_SCOPE_MISMATCH', 'Исходная операция не соответствует сообщению и клиенту', 403);
  return { message, thread };
}

async function echoThread(tx, actor, connection, payload) {
  requireThat(payload.sender_kind === 'phone' || payload.sender_kind === 'messenger', 'WAZZUP_SENDER_KIND_REQUIRED', 'Нужен явный тип контакта');
  requireThat(payload.channel_code === 'telegram' && connection.channel_codes_json.includes(payload.channel_code), 'INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал сообщения больше не разрешён');
  const address = wazzupThreadAddress(connection.settings_json, payload.external_thread_id);
  requireThat(address, 'INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал внешнего диалога больше не разрешён');
  if (payload.sender_kind === 'messenger') requireThat(payload.sender === `wazzup:${address.channelId}:${address.chatId}`, 'INTEGRATION_SENDER_MISMATCH', 'Контакт не соответствует внешнему диалогу');
  await tx.lock(`incoming-thread:${connection.id}:${payload.external_thread_id}`);
  const threads = await tx.list('communication_threads', { where: { connection_id: connection.id, external_thread_id: payload.external_thread_id }, limit: 2 });
  requireThat(threads.length <= 1, 'INTEGRATION_THREAD_DUPLICATE', 'Внешний диалог связан неоднозначно', 409);
  let thread = threads[0];
  if (thread) {
    await checkedThread(tx, actor, thread, connection);
    await tx.lock(`client:${tx.networkId}:${thread.client_id}`);
  } else {
    const sender = normalizeContact(payload.sender_kind, payload.sender);
    await tx.lock(`contact:${tx.networkId}:${payload.sender_kind}:${sender}`);
    const contactCandidates = await tx.list('client_contacts', { where: { kind: payload.sender_kind, normalized_value: sender, active: 'true' }, limit: SCAN_LIMIT });
    unresolved(contactCandidates.length < SCAN_LIMIT);
    const contacts = contactCandidates.filter(contact => contact.provider_connection_id === connection.id || (payload.sender_kind === 'phone' && !contact.provider_connection_id));
    requireThat(contacts.length === 1, 'INTEGRATION_CONTACT_REVIEW_REQUIRED', 'Нет единственного точного контакта клиента', 409);
    const contact = contacts[0];
    requireRecord(actor, contact);
    const client = await tx.get('clients', contact.client_id);
    requireRecord(actor, client);
    requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен');
    await tx.lock(`client:${tx.networkId}:${idOf(client)}`);
    await tx.lock(`outgoing-thread:${connection.id}:${idOf(client)}:${payload.channel_code}`);
    // WF18 pending phone threads target the primary provider channel only.
    const mayAdopt = payload.sender_kind === 'phone' && address.channelId === connection.settings_json.external_channel_id?.toLowerCase();
    const pending = mayAdopt ? await tx.list('communication_threads', { where: { client_id: idOf(client), connection_id: connection.id, channel_code: payload.channel_code, external_thread_id: `contact:${idOf(contact)}:${payload.channel_code}` }, limit: 2 }) : [];
    requireThat(pending.length <= 1, 'INTEGRATION_THREAD_DUPLICATE', 'Начатый диалог связан неоднозначно', 409);
    if (pending[0]) {
      await checkedThread(tx, actor, pending[0], connection);
      thread = await tx.update('communication_threads', idOf(pending[0]), { external_thread_id: payload.external_thread_id });
    } else thread = await tx.create('communication_threads', { client_id: idOf(client), connection_id: connection.id, channel_code: payload.channel_code, external_thread_id: payload.external_thread_id });
  }
  requireThat(thread.channel_code === payload.channel_code, 'INTEGRATION_CHANNEL_MISMATCH', 'Канал не соответствует диалогу');
  // Re-read after the client lock to honour changes made by another command.
  thread = await tx.get('communication_threads', idOf(thread));
  await checkedThread(tx, actor, thread, connection);
  return thread;
}

async function updateStatus(tx, actor, message, payload, occurredAt, connection, expectedThread, { echo = false, native = false } = {}) {
  message = await tx.get('messages', idOf(message), { lock: true });
  requireRecord(actor, message);
  const thread = await tx.get('communication_threads', message.thread_id);
  await checkedThread(tx, actor, thread, connection);
  requireThat(idOf(thread) === idOf(expectedThread) && message.client_id === thread.client_id && message.direction === 'out', 'MESSAGE_SCOPE_MISMATCH', 'Сообщение изменило диалог или клиента', 403);
  requireThat(!message.provider_message_id || message.provider_message_id === payload.provider_message_id, 'INTEGRATION_REFERENCE_MISMATCH', 'Внешний идентификатор сообщения изменился');
  const next = payload.state === 'accepted' ? 'queued' : payload.state;
  requireThat(Object.hasOwn(rank, next), 'INTEGRATION_MESSAGE_STATE_INVALID', 'Неизвестный статус сообщения');
  const state = rank[next] >= (rank[message.state] ?? 0) ? next : message.state;
  const patch = { provider_message_id: payload.provider_message_id, state };
  if (echo && native) patch.occurred_at = occurredAt;
  // Echo occurredAt is the sending time; delivery/read times only come from
  // timestamped status events. Late status events may fill missing timestamps
  // while the message remains in its already more advanced state.
  if (echo) {
    if (['sent', 'delivered', 'read'].includes(next) && !message.sent_at) patch.sent_at = occurredAt;
  } else if (['sent', 'delivered', 'read'].includes(next) && !message[`${next}_at`]) patch[`${next}_at`] = occurredAt;
  if (state === 'failed') patch.failure_code = payload.failure_code ?? message.failure_code ?? 'PROVIDER_MESSAGE_FAILED';
  return tx.update('messages', idOf(message), patch);
}

async function advanceThread(tx, actor, connection, thread, occurredAt) {
  // WF18 does not take the client advisory lock when using an existing thread.
  // Compare only after acquiring its row lock, never against the earlier read.
  const current = await tx.get('communication_threads', idOf(thread), { lock: true });
  await checkedThread(tx, actor, current, connection);
  if (!current.last_message_at || current.last_message_at < occurredAt) return tx.update('communication_threads', idOf(current), { last_message_at: occurredAt });
  return current;
}

async function authorEmployee(tx, actor, userId) {
  if (!userId) return undefined;
  const employees = await tx.list('employees', { where: { user_id: userId, status: 'active' }, limit: 2 });
  if (employees.length !== 1) return undefined;
  try { requireRecord(actor, employees[0]); }
  catch (error) { if (error instanceof DomainError && error.status === 403) return undefined; throw error; }
  return idOf(employees[0]);
}

export async function applyWazzupEcho(tx, actor, event, envelope, connection) {
  connection = await currentConnection(tx, actor, event, connection);
  const payload = envelope.payload;
  await tx.lock(`wazzup-message:${connection.id}:${payload.provider_message_id}`);
  const thread = await echoThread(tx, actor, connection, payload);
  const { outbox, events } = await matchingOutbox(tx, actor, connection, payload);
  const found = await matchingMessage(tx, actor, connection, payload.provider_message_id);
  const native = outbox ? await outboxMessage(tx, actor, connection, outbox) : null;
  if (native && found) unresolved(idOf(native.message) === idOf(found.message));
  const existing = native ?? found;
  if (existing) {
    requireThat(idOf(existing.thread) === idOf(thread), 'MESSAGE_SCOPE_MISMATCH', 'Сообщение относится к другому внешнему диалогу', 403);
    const origin = existing.message.integration_event_id ? await tx.get('integration_events', existing.message.integration_event_id, { optional: true }) : null;
    const nativeOrigin = origin?.direction === 'out' && origin.event_kind === 'message.send' && origin.connection_id === connection.id;
    if (nativeOrigin) requireRecord(actor, origin);
    const message = await updateStatus(tx, actor, existing.message, payload, envelope.occurred_at, connection, thread, { echo: true, native: nativeOrigin });
    await advanceThread(tx, actor, connection, thread, envelope.occurred_at);
    return { message, thread, duplicate: true };
  }
  // A send can be committed while its provider receipt is still in flight. A
  // webhook must retry instead of creating a second outgoing message then.
  unresolved(!events.some(row => row.payload_json?.payload?.thread_id === idOf(thread)
    && !row.result_json?.receipt?.provider_reference && !row.result_json?.reconciliation?.provider_reference
    && ['pending', 'claimed', 'retry', 'unknown_effect', 'needs_attention'].includes(row.state)));
  const employeeId = await authorEmployee(tx, actor, payload.author_id);
  const message = await tx.create('messages', { thread_id: idOf(thread), client_id: thread.client_id, direction: 'out', text: payload.text,
    occurred_at: envelope.occurred_at, state: 'queued', provider_message_id: payload.provider_message_id,
    integration_event_id: idOf(event), ...(tx.operationId ? { operation_id: tx.operationId } : {}), ...(employeeId ? { employee_id: employeeId } : {}) });
  const updated = await updateStatus(tx, actor, message, payload, envelope.occurred_at, connection, thread, { echo: true });
  await advanceThread(tx, actor, connection, thread, envelope.occurred_at);
  return { message: updated, thread };
}

export async function applyWazzupMessageStatus(tx, actor, event, envelope, connection) {
  connection = await currentConnection(tx, actor, event, connection);
  const payload = envelope.payload;
  await tx.lock(`wazzup-message:${connection.id}:${payload.provider_message_id}`);
  const { outbox } = await matchingOutbox(tx, actor, connection, payload);
  const found = await matchingMessage(tx, actor, connection, payload.provider_message_id);
  const native = outbox ? await outboxMessage(tx, actor, connection, outbox) : null;
  if (native && found) unresolved(idOf(native.message) === idOf(found.message));
  const target = native ?? found;
  unresolved(target);
  await tx.lock(`client:${tx.networkId}:${target.thread.client_id}`);
  await checkedThread(tx, actor, await tx.get('communication_threads', idOf(target.thread)), connection);
  return { message: await updateStatus(tx, actor, target.message, payload, envelope.occurred_at, connection, target.thread) };
}
