import { allBranches } from '../access/access-policy.mjs';
import { authorizeCommand, requireRecord, requireRole } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { digest } from '../store.mjs';

const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const fail = ok => requireThat(ok, 'BONUS_POLICY_PACKET_INVALID', 'Проверьте версии и область правил бонусов', 422);
const catalogModules = { retail: 'retail_items', package: 'product_templates', certificate: 'product_templates' };

async function validateRedemptionCatalog(tx, actor, row) {
  const catalog = row.redemption_catalog;
  fail(catalog && typeof catalog === 'object' && !Array.isArray(catalog));
  const groups = Object.entries(catalog);
  fail(row.redemption_goods === 'selected' ? groups.length > 0 : groups.length === 0);
  for (const [kind, ids] of groups) {
    fail(Object.hasOwn(catalogModules, kind) && Array.isArray(ids) && ids.length > 0 &&
      ids.length <= 2000 && ids.every(id) && new Set(ids).size === ids.length);
    for (const recordId of ids) {
      const record = await tx.get(catalogModules[kind], recordId);
      requireRecord(actor, record);
      fail((kind === 'retail' || record.kind === kind) &&
        (!record.branch_ids?.length || record.branch_ids.some(branch => row.branch_ids.includes(branch))));
    }
  }
}

export function authorizeBonusPolicy(tx, actor, request) {
  authorizeCommand(actor, 'WF-24');
  requireRole(actor, 'owner');
  requireThat(allBranches(actor), 'BRANCH_FORBIDDEN', 'Для публикации бонусов нужен доступ ко всей сети', 403);
  requireThat(request.networkId === tx.networkId && request.networkId === actor.networkId,
    'NETWORK_FORBIDDEN', 'Неверная сеть', 403);
}

export async function publishBonusPolicy(tx, actor, request) {
  authorizeBonusPolicy(tx, actor, request);
  const { policies, sourceProofSha256, stage } = request;
  const keys = ['networkId', 'mode', 'stage', 'policies', 'sourceProofSha256'];
  fail(['preview', 'publish'].includes(stage) &&
    fields(request, stage === 'publish' ? [...keys, 'previewHash'] : keys) &&
    Array.isArray(policies) && policies.length > 0 && policies.length <= 10 && sha(sourceProofSha256));
  await tx.lock(`bonus-policy:${tx.networkId}`);
  const typeIds = new Set();
  const prior = [];
  for (const row of policies) {
    fail(fields(row, ['network_id', 'card_type_id', 'version', 'name', 'source_system', 'source_tenant',
      'source_type_id', 'effective_at', 'enabled', 'branch_ids', 'auto_issue', 'card_inactive_days',
      'redemption_services', 'redemption_goods', 'redemption_catalog', 'redemption_max_bps', 'accrual_program']) &&
      row.network_id === tx.networkId && id(row.card_type_id) && !typeIds.has(row.card_type_id) &&
      Number.isSafeInteger(row.version) && row.version >= 1 && row.version <= 2147483647 &&
      typeof row.name === 'string' && row.name.trim() && row.name.length <= 240 &&
      row.source_system === 'yclients' && row.source_tenant === '624783' && id(row.source_type_id) &&
      typeof row.effective_at === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.effective_at) &&
      Number.isFinite(Date.parse(row.effective_at)) && typeof row.enabled === 'boolean' &&
      typeof row.auto_issue === 'boolean' && (row.card_inactive_days === null ||
        Number.isSafeInteger(row.card_inactive_days) && row.card_inactive_days > 0 && row.card_inactive_days <= 3650) &&
      ['all', 'selected', 'none'].includes(row.redemption_services) &&
      ['all', 'selected', 'none'].includes(row.redemption_goods) &&
      (row.redemption_max_bps === null || Number.isSafeInteger(row.redemption_max_bps) &&
        row.redemption_max_bps >= 1 && row.redemption_max_bps <= 10000) &&
      Array.isArray(row.branch_ids) && row.branch_ids.length > 0 && row.branch_ids.length <= 100 &&
      row.branch_ids.every(id) && new Set(row.branch_ids).size === row.branch_ids.length);
    typeIds.add(row.card_type_id);
    for (const branchId of row.branch_ids) {
      const branch = await tx.get('branches', branchId);
      requireRecord(actor, branch);
      requireThat(branch.active, 'BRANCH_INACTIVE', 'Филиал неактивен', 409);
    }
    await validateRedemptionCatalog(tx, actor, row);
    const accrualProgram = row.accrual_program === null ? null : JSON.stringify(row.accrual_program);
    const { rows: [observed] } = await tx.query(`SELECT
      public.epilaniya_valid_bonus_accrual_program($1::jsonb) AS valid_program,
      (SELECT to_jsonb(policy) FROM public.epilaniya_client_bonus_card_policy policy
        WHERE network_id=$2 AND card_type_id=$3 ORDER BY version DESC LIMIT 1) AS latest,
      EXISTS(SELECT 1 FROM public.epilaniya_client_bonus_card_policy
        WHERE network_id=$2 AND source_system=$4 AND source_tenant=$5 AND source_type_id=$6
          AND card_type_id<>$3) AS conflicting_type`, [accrualProgram, tx.networkId,
    row.card_type_id, row.source_system, row.source_tenant, row.source_type_id]);
    fail(observed.valid_program && !observed.conflicting_type);
    const latest = observed.latest;
    requireThat(row.version === (latest?.version ?? 0) + 1 &&
      (!latest || Date.parse(row.effective_at) > Date.parse(latest.effective_at) &&
        Date.parse(row.effective_at) >= Date.now() - 60000),
    'BONUS_POLICY_VERSION_CONFLICT', 'Версия или дата правил изменилась, повторите предпросмотр', 409);
    prior.push(latest);
  }
  const previewHash = digest({ networkId: tx.networkId, policies, sourceProofSha256, prior });
  if (stage === 'preview') return { previewHash, count: policies.length };
  requireThat(request.previewHash === previewHash, 'BONUS_POLICY_PREVIEW_CHANGED',
    'Правила изменились, повторите предпросмотр', 409);
  await tx.query(`INSERT INTO public.epilaniya_client_bonus_card_policy
    (network_id,card_type_id,version,name,source_system,source_tenant,source_type_id,effective_at,
     enabled,branch_ids,auto_issue,card_inactive_days,redemption_services,redemption_goods,redemption_catalog,
     redemption_max_bps,accrual_program)
    SELECT network_id,card_type_id,version,name,source_system,source_tenant,source_type_id,effective_at,
      enabled,branch_ids,auto_issue,card_inactive_days,redemption_services,redemption_goods,redemption_catalog,
      redemption_max_bps,accrual_program
    FROM jsonb_populate_recordset(NULL::public.epilaniya_client_bonus_card_policy,$1::jsonb)`, [JSON.stringify(policies)]);
  await tx.audit('networks', tx.networkId, 'bonus_policy_publish', null,
    { sourceProofSha256, previewHash, policies: policies.map(row => ({ cardTypeId: row.card_type_id,
      version: row.version, effectiveAt: row.effective_at })) });
  return { previewHash, count: policies.length, published: true };
}
