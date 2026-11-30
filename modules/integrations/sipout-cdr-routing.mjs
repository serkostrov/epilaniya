import { requireRecord } from '../domain/access/auth.mjs';
import { requireThat } from '../domain/errors.mjs';

// All candidates are read in the network before checking the selected record's
// actor scope. Hidden records cannot make an ambiguous phone appear unique.
export async function latestOpenSipoutLead(tx, actor, { clientId, branchId, startedAt }) {
  await tx.lock(`client:${tx.networkId}:${clientId}`);
  const client = await tx.get('clients', clientId, { lock: true });
  requireRecord(actor, client);
  if (!client.active || client.merged_into_id) return null;
  const candidates = await tx.list('leads', {
    where: { client_id: clientId, closed_at: null },
    order: 'created_at', descending: true, limit: 1001,
  });
  requireThat(candidates.length < 1001, 'CALL_LEAD_LOOKUP_INCOMPLETE', 'Слишком много сделок для привязки звонка', 409);
  candidates.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    (BigInt(a.recordID) < BigInt(b.recordID) ? 1 : -1));
  for (const lead of candidates) {
    if (branchId && lead.branch_id && lead.branch_id !== branchId) continue;
    if (!Number.isFinite(Date.parse(lead.createdAt)) || Date.parse(lead.createdAt) > Date.parse(startedAt)) continue;
    const stage = await tx.get('lifecycle_states', lead.stage_id);
    if (stage.entity_kind !== 'lead' || !stage.active || stage.is_terminal !== false) continue;
    requireRecord(actor, lead);
    return lead;
  }
  return null;
}
