import {expiredBonusLots,postExpiredBonusLots} from './bonus-expiry.mjs';
import { authorizeCommand, filterRecords, readPolicy, requireBranch, requireRecord } from '../access/auth.mjs';
import { allBranches } from '../access/access-policy.mjs';
import { requireThat } from '../errors.mjs';
import { operationPermission, requireOperationPermission } from '../access/operation-permissions.mjs';

const maxId = 9223372036854775807n;
const maxAdjustmentMinor = 999999999999999n;
const maxCardsPerClient = 100;
const manualFields = new Set([
  'networkId', 'mode', 'clientId', 'branchId', 'cardId', 'direction', 'amountMinor', 'reason',
]);
const issueFields = new Set(['networkId', 'mode', 'clientId', 'branchId', 'cardTypeId', 'reason']);
const cardNumber = `CASE WHEN jsonb_typeof(source_payload->'cardNumber') = 'string'
  AND length(btrim(source_payload->>'cardNumber')) BETWEEN 1 AND 80
  THEN btrim(source_payload->>'cardNumber') END AS number`;

const isId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= maxId;
const cardProjection = row => ({
  id: row.id,
  type: row.type,
  name: row.name,
  status: row.status,
  sourceSystem: row.source_system,
  sourceCardId: row.source_card_id,
  sourceCardTypeId: row.source_card_type_id,
  number: row.number,
  balanceMinor: row.status === 'reconciliation_required' ? null : row.balance_minor,
});

const entryProjection = row => ({
  id: row.id,
  cardId: row.card_id,
  branchId: row.branch_id,
  kind: row.kind,
  amountMinor: row.amount_minor,
  effectiveAt: row.effective_at.toISOString(),
  reason: row.reason,
  actorId: row.actor_id,
  actorName: row.actor_name ?? null,
  sourceSystem: row.source_system,
  sourceReference: row.source_reference,
  sourceType: row.source_type,
  operationId: row.operation_id,
});

export function parseClientBonusesQuery(params) {
  const seen = new Set();
  for (const key of params.keys()) {
    requireThat(!seen.has(key) && ['networkId', 'cardId', 'beforeId', 'limit', 'branchId'].includes(key),
      'CLIENT_BONUS_QUERY_INVALID', 'Неизвестный или повторяющийся параметр');
    seen.add(key);
  }
  const networkId = params.get('networkId'), cardId = params.get('cardId'), beforeId = params.get('beforeId');
  const branchId = params.get('branchId');
  const size = params.get('limit');
  const limit = size === null ? 30 : Number(size);
  requireThat(isId(networkId) && (cardId === null || isId(cardId)) && (branchId === null || isId(branchId)) &&
    (beforeId === null || isId(beforeId) && cardId !== null) &&
    (size === null || /^[1-9]\d?$|^100$/.test(size)),
  'CLIENT_BONUS_QUERY_INVALID', 'Укажите корректные параметры списка бонусов');
  return { networkId, cardId, beforeId, limit, ...(branchId ? { branchId } : {}) };
}

async function visibleClient(tx, actor, clientId, lock = false) {
  requireThat(isId(clientId) && actor.networkId === tx.networkId,
    'CLIENT_BONUS_CONTEXT_INVALID', 'Неверный контекст клиента');
  readPolicy(actor, 'clients');
  const client = await tx.get('clients', clientId, { lock });
  requireRecord(actor, client);
  requireThat(filterRecords(actor, 'clients', [client]).length === 1,
    'ROLE_FORBIDDEN', 'Нет права читать клиента', 403);
  return client;
}

async function editableBranches(tx, actor) {
  if (!actor.allowedActions?.includes('WF-01') || !operationPermission(actor, 'adjust_client_bonuses')) return [];
  const branches = await tx.list('branches', { where: { active: 'true' }, limit: 1000 });
  return branches
    .filter(branch => allBranches(actor) || actor.branches.includes(branch.recordID))
    .map(branch => branch.recordID);
}

export async function activeBonusCardPolicies(tx, { branchIds, cardTypeId = null, autoIssue = false, clientId = null }) {
  if (!branchIds.length) return [];
  const policies = (await tx.query(`WITH latest AS (
      SELECT DISTINCT ON (card_type_id) * FROM public.epilaniya_client_bonus_card_policy
      WHERE network_id = $1 AND effective_at <= statement_timestamp() AND ($3::text IS NULL OR card_type_id = $3)
      ORDER BY card_type_id, effective_at DESC
    ) SELECT latest.card_type_id AS id, latest.name, latest.version, latest.source_system, latest.source_tenant,
      latest.source_type_id, latest.auto_issue, latest.card_inactive_days, latest.redemption_services,
      latest.redemption_goods, latest.redemption_catalog, latest.redemption_max_bps, latest.accrual_program,
      ARRAY(SELECT DISTINCT branch::text FROM unnest(latest.branch_ids) AS scope(branch)
        WHERE branch = ANY($2::bigint[]) ORDER BY branch::text) AS branch_ids
    FROM latest WHERE latest.enabled AND latest.branch_ids && $2::bigint[] AND (NOT $4 OR latest.auto_issue)
      AND ($5::bigint IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.epilaniya_client_bonus_cards AS card
        WHERE card.network_id = latest.network_id AND card.client_id = $5 AND (
          (card.source_system = 'crm' AND card.source_tenant = 'native' AND card.source_card_type_id = latest.card_type_id)
          OR EXISTS (SELECT 1 FROM public.epilaniya_client_bonus_card_policy AS historical
            WHERE historical.network_id = latest.network_id AND historical.card_type_id = latest.card_type_id
              AND historical.source_system = card.source_system AND historical.source_tenant = card.source_tenant
              AND historical.source_type_id = card.source_card_type_id)
        ))) ORDER BY latest.name, latest.card_type_id`,
  [tx.networkId, branchIds, cardTypeId, autoIssue, clientId])).rows;
  return policies;
}

export async function readClientBonuses(tx, actor, clientId, query) {
  requireThat(query.networkId === tx.networkId, 'NETWORK_FORBIDDEN', 'Неверная сеть', 403);
  const client = await visibleClient(tx, actor, clientId);
  const editableBranchIds = client.active === true && !client.merged_into_id
    ? await editableBranches(tx, actor) : [];
  const issuableCardTypes = (await activeBonusCardPolicies(tx, { branchIds: editableBranchIds, clientId }))
    .map(({ id, name, branch_ids }) => ({ id, name, branchIds: branch_ids }));
  const asOf = new Date().toISOString();
  const cards = (await tx.query(`SELECT card.id::text, card.type, card.name, card.status,
      card.source_system, card.source_card_id, card.source_card_type_id, ${cardNumber},
      COALESCE((SELECT sum(entry.amount_minor) FROM public.epilaniya_client_bonus_entries AS entry
        WHERE entry.network_id = card.network_id AND entry.card_id = card.id
          AND entry.effective_at <= $4::timestamptz), 0)::text AS balance_minor
    FROM public.epilaniya_client_bonus_cards AS card
    WHERE card.network_id = $1 AND card.client_id = $2 ORDER BY card.id LIMIT $3`,
  [tx.networkId, clientId, maxCardsPerClient + 1, asOf])).rows.map(cardProjection);
  for (const card of cards) {
    if (card.balanceMinor === null) continue;
    const expired = await expiredBonusLots(tx, card.id, asOf);
    card.balanceMinor = (BigInt(card.balanceMinor) - expired.reduce((sum, lot) => sum + lot.amount, 0n)).toString();
  }
  requireThat(cards.length <= maxCardsPerClient, 'CLIENT_BONUS_CARD_LIMIT',
    'Список бонусных карт превышает допустимый размер', 409);
  const cardId = query.cardId ?? cards.find(card => card.status === 'active')?.id ?? cards[0]?.id ?? null;
  requireThat(cardId === null || cards.some(card => card.id === cardId),
    'CLIENT_BONUS_CARD_NOT_FOUND', 'Бонусная карта не найдена', 404);
  const base = { clientId, networkId: tx.networkId, cards, editableBranchIds, issuableCardTypes, canExport: allBranches(actor) };
  if (cardId === null) return { ...base, history: { cardId, entries: [], nextBeforeId: null } };
  const args = [tx.networkId, cardId, allBranches(actor) ? null : actor.branches];
  const scope = 'entry.network_id = $1 AND entry.card_id = $2 AND ($3::bigint[] IS NULL OR entry.branch_id = ANY($3))';
  let cursorFilter = '';
  if (query.beforeId !== null) {
    const cursor = (await tx.query(`SELECT effective_at::text FROM public.epilaniya_client_bonus_entries AS entry
      WHERE ${scope} AND entry.id = $4`, [...args, query.beforeId])).rows[0];
    requireThat(cursor, 'CLIENT_BONUS_CURSOR_INVALID', 'Страница истории больше недоступна', 404);
    args.push(cursor.effective_at, query.beforeId);
    cursorFilter = 'AND (entry.effective_at, entry.id) < ($4::timestamptz, $5::bigint)';
  }
  args.push(query.limit + 1);
  const rows = (await tx.query(`SELECT entry.id::text, entry.card_id::text, entry.branch_id::text, entry.kind,
      entry.amount_minor::text, entry.effective_at, entry.reason, entry.actor_id::text, actor.name AS actor_name,
      entry.source_system, entry.source_reference, entry.source_type, entry.operation_id::text
    FROM public.epilaniya_client_bonus_entries AS entry
    LEFT JOIN public.users AS actor ON entry.source_system = 'crm' AND actor.id = entry.actor_id
    WHERE ${scope} ${cursorFilter} ORDER BY entry.effective_at DESC, entry.id DESC LIMIT $${args.length}`, args)).rows;
  const entries = rows.slice(0, query.limit).map(entryProjection);
  return { ...base, history: { cardId, entries, nextBeforeId: rows.length > query.limit ? entries.at(-1).id : null } };
}

export function validateClientBonusAdjustment(request, networkId) {
  requireThat(request?.mode === 'bonus_adjust' && request.networkId === networkId &&
    Object.keys(request).every(key => manualFields.has(key)) && isId(request.clientId) &&
    isId(request.branchId) && isId(request.cardId) && ['credit', 'debit'].includes(request.direction) &&
    typeof request.amountMinor === 'string' && /^[1-9]\d{0,14}$/.test(request.amountMinor) &&
    typeof request.reason === 'string' && request.reason.length <= 500 && request.reason.trim(),
  'CLIENT_BONUS_ADJUSTMENT_INVALID', 'Укажите карту, филиал, сумму и причину изменения бонусов');
  return request;
}

function validateClientBonusIssue(request, networkId) {
  requireThat(request?.mode === 'bonus_issue' && request.networkId === networkId &&
    Object.keys(request).every(key => issueFields.has(key)) && isId(request.clientId) &&
    isId(request.branchId) && isId(request.cardTypeId) && typeof request.reason === 'string' &&
    request.reason.length <= 500 && request.reason.trim(),
  'CLIENT_BONUS_ISSUE_INVALID', 'Укажите тип карты, филиал и причину выдачи');
  return request;
}

async function authorizeBonusWrite(tx, actor, request, lock = false) {
  authorizeCommand(actor, 'WF-01');
  requireOperationPermission(actor, 'adjust_client_bonuses');
  requireBranch(actor, request.branchId);
  const branch = await tx.get('branches', request.branchId);
  requireRecord(actor, branch);
  requireThat(branch.active === true, 'BRANCH_INACTIVE', 'Филиал неактивен', 409);
  return visibleClient(tx, actor, request.clientId, lock);
}

async function adjustmentCard(tx, request, lock = false) {
  const card = (await tx.query(`SELECT id::text, type, name, status, source_system, source_card_id, source_card_type_id, ${cardNumber}
    FROM public.epilaniya_client_bonus_cards WHERE network_id = $1 AND client_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
  [tx.networkId, request.clientId, request.cardId])).rows[0];
  requireThat(card, 'CLIENT_BONUS_CARD_NOT_FOUND', 'Бонусная карта не найдена', 404);
  return card;
}

export async function authorizeClientBonusReplay(tx, actor, request) {
  const issue = request.mode === 'bonus_issue';
  (issue ? validateClientBonusIssue : validateClientBonusAdjustment)(request, tx.networkId);
  const client = await authorizeBonusWrite(tx, actor, request);
  requireThat(!client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента объединена', 409);
  if (!issue) await adjustmentCard(tx, request);
}

export async function adjustClientBonus(tx, actor, request) {
  validateClientBonusAdjustment(request, tx.networkId);
  await tx.lock(`client:${tx.networkId}:${request.clientId}`);
  const client = await authorizeBonusWrite(tx, actor, request, true);
  requireThat(client.active === true && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна', 409);
  requireThat(isId(tx.operationId) && isId(actor.id), 'CLIENT_BONUS_OPERATION_REQUIRED',
    'Начисление и списание выполняются бизнес-операцией', 500);
  const card = await adjustmentCard(tx, request, true);
  requireThat(card.status === 'active', 'CLIENT_BONUS_CARD_INACTIVE', 'Бонусная карта недоступна для изменения', 409);
  const asOf = new Date().toISOString();
  await postExpiredBonusLots(tx, actor, request.cardId, request.branchId, { asOf });
  const balance = BigInt((await tx.query(`SELECT COALESCE(sum(amount_minor), 0)::text AS balance
    FROM public.epilaniya_client_bonus_entries
    WHERE network_id = $1 AND card_id = $2 AND effective_at <= $3::timestamptz`,
  [tx.networkId, request.cardId, asOf])).rows[0].balance);
  const amount = BigInt(request.amountMinor) * (request.direction === 'credit' ? 1n : -1n);
  const next = balance + amount;
  requireThat(request.direction === 'credit' || next >= 0n,
    'CLIENT_BONUS_INSUFFICIENT_BALANCE', 'Недостаточно бонусов на выбранной карте', 409);
  requireThat(next <= maxAdjustmentMinor, 'CLIENT_BONUS_BALANCE_LIMIT', 'Превышен допустимый бонусный баланс', 409);
  const entry = (await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
    (network_id, card_id, branch_id, kind, amount_minor, effective_at, actor_id, reason, operation_id,
      source_system, source_tenant, source_type)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'crm', 'native', $10)
    RETURNING id::text, card_id::text, branch_id::text, kind, amount_minor::text, effective_at,
      reason, actor_id::text, source_system, source_reference, source_type, operation_id::text`,
  [tx.networkId, request.cardId, request.branchId, request.direction, amount.toString(), asOf, actor.id,
    request.reason.trim(), tx.operationId, request.direction === 'credit' ? 'manual_credit' : 'manual_debit'])).rows[0];
  return {
    entry: entryProjection({ ...entry, actor_name: actor.name }),
    card: cardProjection({ ...card, balance_minor: next.toString() }),
  };
}

export async function insertNativeBonusCard(tx, actor, { clientId, branchId, reason }, policy, sourceType = 'manual_issue') {
  requireThat(isId(tx.operationId) && isId(actor.id), 'CLIENT_BONUS_OPERATION_REQUIRED',
    'Выдача карты выполняется бизнес-операцией', 500);
  const issue = { clientId, branchId, actorId: actor.id, operationId: tx.operationId, reason: reason.trim(),
    cardTypeId: policy.id, policyVersion: policy.version, sourceType };
  const card = (await tx.query(`INSERT INTO public.epilaniya_client_bonus_cards
    (network_id, client_id, type, name, status, source_system, source_tenant, source_card_id, source_card_type_id, source_payload)
    VALUES ($1, $2, 'bonus', $3, 'active', 'crm', 'native', $4, $5, $6::jsonb)
    RETURNING id::text, type, name, status, source_system, source_card_id, source_card_type_id, ${cardNumber}`,
  [tx.networkId, clientId, policy.name, `issue:${clientId}:${policy.id}`, policy.id, JSON.stringify({ issue })])).rows[0];
  return { card: cardProjection({ ...card, balance_minor: '0' }), issue };
}

export async function issueClientBonusCard(tx, actor, input) {
  const request = validateClientBonusIssue(input, tx.networkId);
  await tx.lock(`client:${tx.networkId}:${request.clientId}`);
  const client = await authorizeBonusWrite(tx, actor, request, true);
  requireThat(client.active === true && !client.merged_into_id, 'CLIENT_INACTIVE', 'Карточка клиента неактивна', 409);
  const [policy] = await activeBonusCardPolicies(tx,
    { branchIds: [request.branchId], cardTypeId: request.cardTypeId, clientId: request.clientId });
  requireThat(policy, 'CLIENT_BONUS_CARD_TYPE_UNAVAILABLE', 'Эта карта уже есть у клиента или недоступна в филиале', 409);
  return insertNativeBonusCard(tx, actor, request, policy);
}

export async function requireMergeWithoutLosingBonusCards(tx, losingClientIds) {
  const card = (await tx.query(`SELECT 1 FROM public.epilaniya_client_bonus_cards
    WHERE network_id = $1 AND client_id = ANY($2::bigint[]) LIMIT 1`, [tx.networkId, losingClientIds])).rows[0];
  requireThat(!card, 'CLIENT_BONUS_MERGE_RECONCILIATION_REQUIRED',
    'У объединяемой карточки есть бонусная карта. Выберите её основной или сначала согласуйте перенос бонусов.', 409);
}
