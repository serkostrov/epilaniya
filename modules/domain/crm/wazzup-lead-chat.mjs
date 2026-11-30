import { filterRecords, hasRole, requireBranch, requireRecord } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { hasExactWazzupManualLink } from './wazzup-manual-link.mjs';
import { IntegrationError } from '../../integrations/errors.mjs';
import { normalizeConnection } from '../../integrations/providers.mjs';
import { createRuntimeAdapterRegistry } from '../../integrations/runtime-adapters.mjs';
import { wazzupThreadAddress } from '../../integrations/wazzup.mjs';

const idOf = record => String(record.recordID ?? record.id);
const MAX_CHATS = 100;
function readable(actor, handle, record) {
  requireRecord(actor, record);
  requireThat(filterRecords(actor, handle, [record]).length === 1, 'READ_FORBIDDEN', 'Запись недоступна', 403);
  return record;
}

/** Exact lead links only. This projection never starts or repairs a chat. */
export async function readWazzupLeadChats(tx, actor, { leadId } = {}) {
  requireThat(hasRole(actor, 'administrator'), 'ROLE_FORBIDDEN', 'Нет доступа к чатам Wazzup', 403);
  requireThat(/^\d+$/.test(String(leadId ?? '')), 'LEAD_REQUIRED', 'Укажите заявку');
  const lead = readable(actor, 'leads', await tx.get('leads', String(leadId)));
  requireThat(/^\d+$/.test(String(lead.branch_id ?? '')), 'BRANCH_FORBIDDEN', 'Не определён филиал заявки', 403);
  requireBranch(actor, lead.branch_id);
  const client = readable(actor, 'clients', await tx.get('clients', lead.client_id));
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна');
  // Enforce module access even for an empty linkage, just as the existing iframe
  // route does. No contact or client-level thread search is permitted here.
  filterRecords(actor, 'communication_threads', []);
  const linked = lead.communication_thread_ids ?? [];
  requireThat(Array.isArray(linked) && linked.every(id => /^\d+$/.test(String(id))), 'WAZZUP_THREAD_LINK_INVALID', 'Некорректная связь диалога с заявкой', 409);
  requireThat(linked.length <= MAX_CHATS, 'WAZZUP_CHAT_LIMIT_EXCEEDED', 'Слишком много связанных диалогов', 409);
  const chats = [], seen = new Set(), connections = new Map();
  const adapter = createRuntimeAdapterRegistry().get('wazzup');
  for (const threadId of [...new Set(linked.map(String))]) {
    const thread = readable(actor, 'communication_threads', await tx.get('communication_threads', threadId));
    requireThat(thread.client_id === idOf(client), 'THREAD_CLIENT_MISMATCH', 'Диалог принадлежит другому клиенту', 403);
    if (thread.channel_code !== 'telegram' || String(thread.external_thread_id ?? '').startsWith('contact:')) continue;
    const connectionId = String(thread.connection_id);
    let connection = connections.get(connectionId);
    if (!connections.has(connectionId)) {
      const current = await tx.get('integration_connections', connectionId);
      requireRecord(actor, current);
      const provider = await tx.get('providers', current.provider_id);
      requireRecord(actor, provider);
      requireThat(current.branch_ids == null || (Array.isArray(current.branch_ids) &&
        current.branch_ids.every(id => typeof id === 'string' && /^\d+$/.test(id))),
      'INTEGRATION_BRANCH_FORBIDDEN', 'Подключение недоступно в филиале заявки', 403);
      connection = null;
      if (current.enabled === true && provider.active === true && provider.adapter_key === 'wazzup') {
        try {
          const normalized = normalizeConnection({ ...current, adapter_key: provider.adapter_key });
          if (adapter.status(normalized).configured) connection = normalized;
        } catch (error) {
          if (!(error instanceof IntegrationError)) throw error;
          // Malformed/disabled integration settings provide no safe target.
        }
      }
      connections.set(connectionId, connection);
    }
    if (!connection || !connection.channel_codes_json.includes(thread.channel_code)) continue;
    const address = wazzupThreadAddress(connection.settings_json, thread.external_thread_id);
    if (!address) continue;
    if (connection.branch_ids?.length && !connection.branch_ids.includes(String(lead.branch_id))) {
      requireThat(await hasExactWazzupManualLink(tx, actor, thread, address),
        'INTEGRATION_BRANCH_FORBIDDEN', 'Подключение недоступно в филиале заявки', 403);
    }
    const target = `${address.channelId}:${address.chatId}`;
    if (seen.has(target)) continue;
    seen.add(target);
    const name = String(connection.name ?? '').trim() || 'Telegram';
    chats.push({ threadId: idOf(thread), label: `${name} · ${address.chatId}`, channelId: address.channelId, chatType: 'telegram', chatId: address.chatId });
  }
  const labels = new Map();
  for (const chat of chats) labels.set(chat.label, (labels.get(chat.label) ?? 0) + 1);
  for (const chat of chats) if (labels.get(chat.label) > 1) chat.label += ` · ${chat.channelId.slice(0, 8)}`;
  return { chats };
}
