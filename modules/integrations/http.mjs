import { DomainError } from '../domain/errors.mjs';
import { IntegrationError, fail } from './errors.mjs';
import { createRuntimeAdapterRegistry } from './runtime-adapters.mjs';
import { createPersistedIntegrationQueue } from './persistence.mjs';

/** Root HTTP route owns body/timeout limits. This verifies before storing inbox. */
export async function receiveProviderWebhook({ database, connectionId, request, adapters = createRuntimeAdapterRegistry(), serviceActorId = '0' }) {
  try {
    if (!/^\d+$/.test(String(connectionId))) fail('INVALID_WEBHOOK_CONNECTION', 'Неверное подключение webhook');
    const connection = await database.transaction(async tx => {
      const row = await tx.get('integration_connections', String(connectionId), { scope: false });
      const provider = await tx.get('providers', row.provider_id, { scope: false });
      if (provider.network_id !== row.network_id) fail('INTEGRATION_SCOPE_MISMATCH', 'Подключение и провайдер относятся к разным сетям');
      if (!provider.active) fail('INTEGRATION_NOT_CONFIGURED', 'Провайдер выключен');
      return { ...row, adapter_key: provider.adapter_key };
    }, { actorId: serviceActorId });
    const queue = createPersistedIntegrationQueue({ database, adapters, actorId: serviceActorId, networkId: connection.network_id });
    const result = await queue.receiveInbox({ connection, request });
    return { accepted: true, processed: result.events.every(event => event.state === 'done'), eventId: result.event?.id ?? null, eventIds: result.events.map(event => event.id ?? event.recordID), quarantinedEventIds: result.events.filter(event => event.event_kind === 'webhook.quarantined').map(event => event.id ?? event.recordID), duplicate: result.duplicate };
  } catch (error) {
    if (error instanceof IntegrationError) throw new DomainError(error.code, error.message, error.code === 'INTEGRATION_NOT_CONFIGURED' ? 503 : error.code === 'INVALID_WEBHOOK_AUTHENTICATION' ? 401 : error.code === 'INTEGRATION_DEDUPE_CONFLICT' ? 409 : 422);
    throw error;
  }
}
