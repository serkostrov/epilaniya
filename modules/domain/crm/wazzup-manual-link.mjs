import { authorizeCommand, fieldsFor, filterRecords, requireBranch, requireRecord, requireRole } from '../access/auth.mjs';
import { requireThat, DomainError } from '../errors.mjs';
import { leadTransition } from './clients.mjs';
import { normalizeConnection } from '../../integrations/providers.mjs';
import { createRuntimeAdapterRegistry } from '../../integrations/runtime-adapters.mjs';
import { wazzupThreadAddress } from '../../integrations/wazzup.mjs';

const ID = /^\d+$/;
const CHANNEL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX = 100;
const idOf = row => String(row.recordID);
const revision = value => Number.isSafeInteger(value) && value >= 1;
const reason = 'Ручная привязка существующего клиента и выбранных заявок к диалогу Wazzup';
const readable = (actor, handle, row) => {
  requireRecord(actor, row);
  requireThat(filterRecords(actor, handle, [row]).length === 1, 'READ_FORBIDDEN', 'Запись недоступна', 403);
  return row;
};
const exactAddress = input => {
  requireThat(typeof input.channelId === 'string' && CHANNEL.test(input.channelId) &&
    input.chatType === 'telegram' && typeof input.chatId === 'string' && ID.test(input.chatId) &&
    input.chatId.length <= 64, 'WAZZUP_CHAT_INVALID', 'Укажите точный диалог Telegram', 422);
  return `${input.channelId}:${input.chatId}`;
};
const markerWhere = (connectionId, externalId) => ({ source_system: 'wazzup-manual',
  source_tenant: connectionId, entity_kind: 'telegram_chat', external_id: externalId });

export function validateWazzupLinkRequest(input, actor) {
  const allowed = new Set(['networkId','expectedActorId','mode','branchId','connectionId','channelId',
    'chatType','chatId','clientId','expectedClientRevision','leads','confirm']);
  requireThat(input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => allowed.has(key)), 'WAZZUP_LINK_INPUT_INVALID', 'Некорректный запрос привязки', 422);
  requireThat(['networkId','branchId','connectionId','clientId'].every(key => typeof input[key] === 'string' && ID.test(input[key])) &&
    input.networkId === actor.networkId && input.mode === 'wazzup_link_existing' && input.confirm === true &&
    revision(input.expectedClientRevision), 'WAZZUP_LINK_INPUT_INVALID', 'Укажите клиента, версию и подтвердите привязку', 422);
  if (Object.hasOwn(input, 'expectedActorId')) requireThat(input.expectedActorId === actor.id, 'ACTOR_CHANGED', 'Пользователь изменился', 409);
  exactAddress(input);
  requireThat(Array.isArray(input.leads) && input.leads.length <= MAX && input.leads.every(row =>
    row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === 2 &&
    typeof row.leadId === 'string' && ID.test(row.leadId) && revision(row.expectedRevision)) &&
    new Set(input.leads.map(row => row.leadId)).size === input.leads.length,
  'WAZZUP_LINK_INPUT_INVALID', 'Укажите версии выбранных существующих заявок', 422);
}

async function connectionFor(tx, actor, connectionId, externalId, ctx = {}) {
  // WF-18 resolves its configured connection internally. Using a chat does not
  // grant read access to the integration settings or provider catalogue.
  const raw = await tx.get('integration_connections', connectionId, { lock: ctx.lock === true });
  requireRecord(actor, raw);
  const provider = await tx.get('providers', raw.provider_id, { lock: ctx.lock === true }); requireRecord(actor, provider);
  requireThat(raw.enabled === true && provider.active === true && provider.adapter_key === 'wazzup',
    'INTEGRATION_NOT_CONFIGURED', 'Подключение Wazzup недоступно', 503);
  const connection = normalizeConnection({ ...raw, adapter_key: provider.adapter_key });
  const adapters = ctx.integrationAdapters ?? ctx.adapters ?? createRuntimeAdapterRegistry();
  requireThat(adapters.get('wazzup').status(connection).configured === true &&
    connection.channel_codes_json.includes('telegram') && wazzupThreadAddress(connection.settings_json, externalId),
  'INTEGRATION_NOT_CONFIGURED', 'Диалог не относится к настроенному подключению', 503);
  return connection;
}

async function requireActiveBranch(tx, actor, branchId, { lock = false } = {}) {
  requireBranch(actor, branchId);
  const branch = readable(actor, 'branches', await tx.get('branches', branchId, { lock }));
  requireThat(branch.active === true, 'BRANCH_INACTIVE', 'Филиал отключён', 409);
}

export async function hasExactWazzupManualLink(tx, actor, thread, address) {
  const externalId = `${address.channelId}:${address.chatId}`;
  if (thread.external_thread_id !== externalId) return false;
  const markers = await tx.list('external_ids', { where: markerWhere(thread.connection_id, externalId), limit: 2 });
  if (markers.length !== 1) return false;
  const [marker] = markers;
  requireRecord(actor, marker);
  return marker.target_module === 'clients' && marker.target_record_id === thread.client_id;
}

async function claims(tx, connectionId, externalId) {
  const threads = await tx.list('communication_threads', { where: { connection_id: connectionId, external_thread_id: externalId }, limit: 2 });
  const markers = await tx.list('external_ids', { where: markerWhere(connectionId, externalId), limit: 2 });
  // Inactive rows retain ownership evidence. Do not narrow to this provider:
  // a foreign provider scope is itself a contradiction requiring review.
  const contacts = await tx.list('client_contacts', { where: { kind: 'messenger', normalized_value: `wazzup:${externalId}` }, limit: MAX + 1 });
  requireThat(contacts.length <= MAX && contacts.every(row => typeof row.client_id === 'string' && ID.test(row.client_id) &&
    (!row.provider_connection_id || row.provider_connection_id === connectionId)),
  'WAZZUP_LINK_CONFLICT', 'Контакт диалога имеет неоднозначную область подключения', 409);
  requireThat(threads.length <= 1 && markers.length <= 1 &&
    (!markers[0] || markers[0].target_module === 'clients') &&
    (!threads[0] || threads[0].channel_code === 'telegram'), 'WAZZUP_LINK_CONFLICT', 'Диалог связан неоднозначно', 409);
  const owners = new Set([threads[0]?.client_id, markers[0]?.target_record_id, ...contacts.map(row => row.client_id)].filter(Boolean));
  requireThat(owners.size <= 1, 'WAZZUP_LINK_CONFLICT', 'Существующие связи диалога расходятся', 409);
  return { thread: threads[0], marker: markers[0], clientId: [...owners][0] };
}

async function checkedClient(tx, actor, clientId, { lock = false } = {}) {
  const client = readable(actor, 'clients', await tx.get('clients', clientId, { lock }));
  requireThat(client.active === true && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна', 409);
  return client;
}

export async function linkExistingWazzupClient(tx, actor, input, ctx = {}) {
  validateWazzupLinkRequest(input, actor);
  requireRole(actor, 'administrator');
  authorizeCommand(actor, 'WF-18');
  if (input.leads.length) authorizeCommand(actor, 'WF-03');
  filterRecords(actor, 'communication_threads', []);
  const externalId = exactAddress(input);
  await connectionFor(tx, actor, input.connectionId, externalId, { ...ctx, lock: true });
  await requireActiveBranch(tx, actor, input.branchId, { lock: true });
  await tx.lock(`incoming-thread:${input.connectionId}:${externalId}`);
  await tx.lock(`contact:${tx.networkId}:messenger:wazzup:${externalId}`);
  await tx.lock(`client:${tx.networkId}:${input.clientId}`);
  if (input.leads.length) await tx.lock(`lead-pipeline:${tx.networkId}`);
  const client = await checkedClient(tx, actor, input.clientId, { lock: true });
  requireThat(client.revision === input.expectedClientRevision, 'REVISION_CONFLICT', 'Карточка клиента изменилась', 409);
  const prior = await claims(tx, input.connectionId, externalId);
  requireThat(!prior.clientId || prior.clientId === input.clientId, 'WAZZUP_LINK_CONFLICT', 'Диалог уже связан с другим клиентом', 409);
  if (prior.thread) readable(actor, 'communication_threads', prior.thread);
  // Validate every chosen lead before creating anything. The outer Engine
  // transaction also rolls back any later failure atomically.
  for (const chosen of [...input.leads].sort((a, b) => a.leadId.localeCompare(b.leadId))) {
    const lead = readable(actor, 'leads', await tx.get('leads', chosen.leadId, { lock: true }));
    requireThat(lead.client_id === input.clientId, 'LEAD_CLIENT_MISMATCH', 'Заявка принадлежит другому клиенту', 409);
    if (lead.branch_id !== input.branchId) await requireActiveBranch(tx, actor, lead.branch_id);
    requireThat(lead.revision === chosen.expectedRevision, 'REVISION_CONFLICT', 'Заявка изменилась', 409);
  }
  const thread = prior.thread ?? await tx.create('communication_threads', { client_id: input.clientId,
    connection_id: input.connectionId, channel_code: 'telegram', external_thread_id: externalId }, { audit: true });
  const marker = prior.marker ?? await tx.create('external_ids', { ...markerWhere(input.connectionId, externalId),
    target_module: 'clients', target_record_id: input.clientId }, { audit: true });
  const leads = [];
  let changed = !prior.thread || !prior.marker;
  for (const chosen of input.leads) {
    const result = await leadTransition(tx, actor, { mode: 'link_thread', leadId: chosen.leadId,
      threadId: idOf(thread), expectedRevision: chosen.expectedRevision }, ctx);
    leads.push({ leadId: chosen.leadId, revision: result.lead.revision });
    changed ||= result.duplicate !== true;
  }
  if (changed) await tx.audit('communication_threads', idOf(thread), 'manual_link', null,
    { clientId: input.clientId, connectionId: input.connectionId, channelId: input.channelId,
      chatType: 'telegram', chatId: input.chatId, markerId: idOf(marker), leads: leads.map(row => row.leadId) }, reason);
  return { state: 'linked', clientId: input.clientId, threadId: idOf(thread), connectionId: input.connectionId,
    channelId: input.channelId, chatType: 'telegram', chatId: input.chatId, branchId: input.branchId,
    leads, duplicate: !changed };
}

export async function readWazzupLinkContext(tx, actor, input, ctx = {}) {
  requireRole(actor, 'administrator');
  authorizeCommand(actor, 'WF-18');
  requireThat(input && typeof input === 'object' && Object.keys(input).every(key => ['networkId','channelId','chatType','chatId','clientId'].includes(key)) &&
    input.networkId === actor.networkId && (!Object.hasOwn(input,'clientId') || typeof input.clientId === 'string' && ID.test(input.clientId)),
  'INVALID_QUERY', 'Некорректный контекст диалога', 422);
  const externalId = exactAddress(input);
  filterRecords(actor, 'communication_threads', []);
  const allBranches = await tx.list('branches', { limit: 1001 });
  requireThat(allBranches.length <= 1000, 'WAZZUP_LINK_CONTEXT_BOUND', 'Слишком много филиалов', 409);
  const branches = filterRecords(actor, 'branches', allBranches).filter(row => row.active === true);
  const rawConnections = await tx.list('integration_connections', { limit: 101 });
  requireThat(rawConnections.length <= MAX, 'WAZZUP_LINK_CONTEXT_BOUND', 'Слишком много подключений', 409);
  const available = [];
  for (const raw of rawConnections) {
    if (!wazzupThreadAddress(raw.settings_json ?? {}, externalId)) continue;
    try {
      available.push(await connectionFor(tx, actor, idOf(raw), externalId, ctx));
    } catch (error) {
      if (!(error instanceof DomainError) || ![403,503].includes(error.status)) throw error;
    }
  }
  requireThat(available.length === 1 && branches.length > 0, 'WAZZUP_CONNECTION_UNRESOLVED', 'Не удалось однозначно определить доступное подключение Wazzup', 409);
  const [connection] = available;
  const prior = await claims(tx, connection.id, externalId);
  if (prior.thread) readable(actor, 'communication_threads', prior.thread);
  if (prior.clientId) await checkedClient(tx, actor, prior.clientId);
  requireThat(!prior.clientId || !input.clientId || prior.clientId === input.clientId,
    'WAZZUP_LINK_CONFLICT', 'Диалог уже связан с другим клиентом', 409);
  const clientId = input.clientId ?? prior.clientId;
  const client = clientId ? await checkedClient(tx, actor, clientId) : null;
  let deals = [], phones;
  if (client) {
    const rows = await tx.list('leads', { where: { client_id: clientId }, limit: 101 });
    requireThat(rows.length <= MAX, 'WAZZUP_LINK_CONTEXT_BOUND', 'Слишком много заявок клиента', 409);
    const sourceIdVisible = fieldsFor(actor, { handle: 'leads', fields: tx.module('leads').definition.fields }).some(field => field.name === 'source_record_id');
    deals = filterRecords(actor, 'leads', rows).filter(row => branches.some(branch => idOf(branch) === row.branch_id))
      .map(row => ({ recordID: idOf(row), label: `Заявка №${sourceIdVisible ? row.source_record_id ?? idOf(row) : idOf(row)}`,
        revision: row.revision, branchId: row.branch_id }));
    try {
      filterRecords(actor, 'client_contacts', []);
      const module = tx.module('client_contacts');
      if (fieldsFor(actor, { handle: 'client_contacts', fields: module.definition.fields }).some(field => field.name === 'normalized_value')) {
        const contacts = await tx.list('client_contacts', { where: { client_id: clientId, kind: 'phone', active: 'true' }, limit: 101 });
        if (contacts.length <= MAX) phones = [...new Set(filterRecords(actor, 'client_contacts', contacts)
          .filter(row => row.active === true && row.kind === 'phone' && /^\+?[1-9]\d{7,14}$/.test(row.normalized_value ?? ''))
          .map(row => row.normalized_value))];
      }
    } catch (error) { if (!(error instanceof DomainError) || error.status !== 403) throw error; }
  }
  const clientNameVisible = fieldsFor(actor, { handle: 'clients', fields: tx.module('clients').definition.fields }).some(field => field.name === 'full_name');
  return { connectionId: connection.id, branches: branches.map(row => ({ recordID: idOf(row), name: row.name || row.code || idOf(row) })),
    ...(prior.clientId ? { existingClientId: prior.clientId } : {}),
    client: client ? { recordID: idOf(client), label: clientNameVisible ? client.full_name || idOf(client) : idOf(client), revision: client.revision,
      ...(phones !== undefined ? { phones } : {}) } : null, deals };
}

/** Recheck live scope on both the original request and its stored result. */
export async function authorizeWazzupManualReplay(tx, actor, value, ctx = {}) {
  requireRole(actor, 'administrator');
  authorizeCommand(actor, 'WF-18');
  const response = value.state === 'linked';
  if (!response) validateWazzupLinkRequest(value, actor);
  requireThat(value.networkId === undefined || value.networkId === actor.networkId, 'NETWORK_FORBIDDEN', 'Другая сеть', 403);
  const externalId = exactAddress(value);
  await connectionFor(tx, actor, value.connectionId, externalId, ctx);
  await requireActiveBranch(tx, actor, value.branchId);
  await checkedClient(tx, actor, value.clientId);
  filterRecords(actor, 'communication_threads', []);
  const prior = await claims(tx, value.connectionId, externalId);
  requireThat(!prior.clientId || prior.clientId === value.clientId, 'WAZZUP_LINK_CONFLICT', 'Владелец диалога изменился', 409);
  if (response) {
    requireThat(prior.thread && prior.marker && idOf(prior.thread) === value.threadId,
      'WAZZUP_LINK_CONFLICT', 'Сохранённая связь диалога изменилась', 409);
  }
  if (prior.thread) readable(actor, 'communication_threads', prior.thread);
  if (value.leads?.length) authorizeCommand(actor, 'WF-03');
  for (const chosen of value.leads ?? []) {
    const lead = readable(actor, 'leads', await tx.get('leads', chosen.leadId));
    if (lead.branch_id !== value.branchId) await requireActiveBranch(tx, actor, lead.branch_id);
    requireThat(lead.client_id === value.clientId && (!response || lead.communication_thread_ids?.includes(value.threadId)),
      'WAZZUP_LINK_CONFLICT', 'Сохранённая связь заявки изменилась', 409);
  }
}
