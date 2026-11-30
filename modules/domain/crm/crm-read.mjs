import { authorizeCommand, requireBranch, requireRecord } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { normalizeConnection, PROVIDER_DEFINITIONS } from '../../integrations/providers.mjs';
import { createRuntimeAdapterRegistry } from '../../integrations/runtime-adapters.mjs';

const WF18_OPERATIONS = new Set(['message.send', 'call.start']);

/**
 * Return only the connection metadata needed to build a WF-18 form.
 * Provider credentials, settings and account identifiers deliberately never
 * cross this boundary. The registry argument is injectable for tests; the
 * production default still reports an unconfigured adapter until a provider
 * implementation is explicitly installed.
 */
export async function readCommunicationOptions(tx, actor, { clientId, branchId, adapters } = {}) {
  authorizeCommand(actor, 'WF-18');
  requireThat(/^\d+$/.test(String(clientId ?? '')), 'CLIENT_REQUIRED', 'Укажите клиента');
  requireThat(/^\d+$/.test(String(branchId ?? '')), 'BRANCH_REQUIRED', 'Укажите филиал');
  requireBranch(actor, String(branchId));
  const branch = await tx.get('branches', String(branchId));
  requireRecord(actor, branch);
  requireThat(branch.active !== false, 'BRANCH_INACTIVE', 'Филиал отключён');
  const client = await tx.get('clients', String(clientId));
  requireRecord(actor, client);
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна');

  const registry = adapters ?? createRuntimeAdapterRegistry();
  const result = [];
  for (const connection of await tx.list('integration_connections', { limit: 100000 })) {
    const branchIds = Array.isArray(connection.branch_ids) ? connection.branch_ids.map(String) : [];
    if (branchIds.length && !branchIds.includes(String(branchId))) continue;
    const provider = await tx.get('providers', connection.provider_id, { optional: true });
    if (!provider || provider.network_id !== actor.networkId) continue;
    const spec = PROVIDER_DEFINITIONS[provider.adapter_key];
    if (!spec) continue;
    const operations = spec.operations.filter(operation => WF18_OPERATIONS.has(operation));
    if (!operations.length) continue;
    const normalized = normalizeConnection({ ...connection, adapter_key: provider.adapter_key });
    const status = registry.get(provider.adapter_key).status(normalized);
    result.push({
      recordID: String(connection.recordID),
      name: String(connection.name ?? provider.name ?? connection.recordID),
      channels: Array.isArray(connection.channel_codes_json) ? connection.channel_codes_json.map(String) : [],
      operations,
      configured: provider.active === true && status.configured === true,
    });
  }
  return { connections: result };
}
