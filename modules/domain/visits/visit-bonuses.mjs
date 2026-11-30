import {expiredBonusLots,postExpiredBonusLots} from '../finance/bonus-expiry.mjs';
import { requireBranch, requireRecord } from '../access/auth.mjs';
import { activeBonusCardPolicies } from '../finance/client-bonuses.mjs';
import { requireThat } from '../errors.mjs';
import { integer, positive, roundDivide } from '../math.mjs';
import { certificateReceivableState } from '../finance/certificate-settlement.mjs';

const max = (a, b) => a > b ? a : b;
const min = (a, b) => a < b ? a : b;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;

export function validateVisitBonus(value) {
  requireThat(value && Object.keys(value).length === 2 && validId(value.cardId) &&
    typeof value.amountMinor === 'string' && /^[1-9]\d{0,14}$/.test(value.amountMinor),
  'VISIT_BONUS_INVALID', 'Укажите карту и сумму бонусов');
  return value;
}

export async function authorizeVisitBonusReplay(tx, actor, request) {
  const bonus = validateVisitBonus(request.bonus);
  requireThat(request.networkId === tx.networkId && request.networkId === actor.networkId,
    'NETWORK_FORBIDDEN', 'Неверная сеть', 403);
  requireBranch(actor, request.branchId);
  if (request.visitId) {
    const visit = await tx.get('visits', request.visitId);
    requireRecord(actor, visit);
    requireThat(visit.client_id === request.clientId && visit.branch_id === request.branchId,
      'VISIT_BONUS_CONTEXT_REQUIRED', 'Данные оплаты относятся к другому визиту', 403);
  }
  const client = await tx.get('clients', request.clientId);
  requireRecord(actor, client);
  const found = (await tx.query(`SELECT 1 FROM public.epilaniya_client_bonus_cards
    WHERE network_id=$1 AND client_id=$2 AND id=$3`, [tx.networkId, request.clientId, bonus.cardId])).rows[0];
  requireThat(found, 'VISIT_BONUS_CARD_UNAVAILABLE', 'Карта недоступна для этой оплаты', 403);
}

export function bonusAccrualAmount(program, eligiblePaidMinor) {
  const paid = integer(eligiblePaidMinor);
  if (!program || paid <= 0n) return 0n;
  const tier = program.tiers.findLast(row => paid >= integer(row.minimumPaidMinor));
  return tier ? roundDivide(paid * BigInt(tier.rateBps), 10000n) : 0n;
}

export function bonusRedemptionLimit(policy, balance, targets, alreadyCovered = 0n) {
  const allowed = targets.filter(({ kind, catalogId }) => {
    if (kind === 'service') return policy.redemption_services === 'all';
    if (!['retail', 'package', 'certificate'].includes(kind)) return false;
    return policy.redemption_goods === 'all' ||
      (policy.redemption_goods === 'selected' && policy.redemption_catalog?.[kind]?.includes(catalogId));
  });
  const subtotal = allowed.reduce((sum, row) => sum + integer(row.priceMinor), 0n);
  const remaining = allowed.reduce((sum, row) => sum + integer(row.outstandingMinor), 0n);
  const limit = policy.redemption_max_bps ? subtotal * BigInt(policy.redemption_max_bps) / 10000n : subtotal;
  return { allowed, maximum: max(0n, min(min(balance, remaining), limit - alreadyCovered)) };
}

async function visitBonusCards(tx, visit, asOf = new Date().toISOString()) {
  const policies = await activeBonusCardPolicies(tx, { branchIds: [visit.branch_id] });
  if (!policies.length) return [];
  const cards = (await tx.query(`SELECT c.id::text, c.name, c.source_system, c.source_tenant, c.source_card_type_id,
      c.source_payload->>'cardNumber' AS number,
      COALESCE((SELECT sum(e.amount_minor) FROM public.epilaniya_client_bonus_entries e
        WHERE e.network_id = c.network_id AND e.card_id = c.id AND e.effective_at <= $3::timestamptz), 0)::text AS balance
    FROM public.epilaniya_client_bonus_cards c
    WHERE c.network_id = $1 AND c.client_id = $2 AND c.status = 'active' ORDER BY c.id`,
  [tx.networkId, visit.client_id, asOf])).rows;
  const eligible = cards.flatMap(card => {
    const policy = policies.find(row => card.source_system === 'crm' && card.source_tenant === 'native' ?
      card.source_card_type_id === row.id :
      card.source_system === row.source_system && card.source_tenant === row.source_tenant &&
      card.source_card_type_id === row.source_type_id);
    return policy ? [{ card, policy }] : [];
  });
  for (const candidate of eligible) {
    candidate.expired = await expiredBonusLots(tx, candidate.card.id, asOf);
    candidate.card.balance = (integer(candidate.card.balance) - candidate.expired.reduce((sum, lot) => sum + lot.amount, 0n)).toString();
  }
  return eligible;
}

export async function readSaleBonusCards(tx, actor, clientId, branchId) {
  requireBranch(actor, branchId);
  if (!actor.allowedActions.includes('WF-08')) return [];
  const cards = await visitBonusCards(tx, { client_id: clientId, branch_id: branchId });
  return cards.filter(({ card }) => integer(card.balance) > 0n).map(({ card }) => ({
    cardId: card.id, name: card.name, number: card.number, balanceMinor: card.balance,
  }));
}

async function postedTargets(tx, visit, saleId) {
  const sales = saleId ? [await tx.get('sales', saleId)] :
    await tx.list('sales', { where: { visit_id: visit.recordID }, limit: 1000 });
  const saleItems = new Map();
  for (const sale of sales) {
    if (sale.state !== 'posted' || sale.client_id !== visit.client_id || sale.branch_id !== visit.branch_id ||
      (sale.visit_id ?? null) !== (visit.recordID ?? null)) continue;
    for (const item of await tx.list('sale_items', { where: { sale_id: sale.recordID }, limit: 1000 })) {
      saleItems.set(item.recordID, { item, sale });
    }
  }
  const obligations = await tx.list('receivables', { where: { client_id: visit.client_id }, limit: 100000 });
  return obligations.flatMap(due => {
    const source = saleItems.get(due.sale_item_id);
    if (!source || due.origin_branch_id !== visit.branch_id) return [];
    return [{ due, ...source, kind: source.item.kind,
      catalogId: source.item.retail_item_id ?? source.item.product_template_id,
      priceMinor: (integer(due.amount_minor) - integer(due.cancelled_minor ?? 0)).toString(), outstandingMinor: due.outstanding_minor }];
  }).sort((a, b) => BigInt(a.due.recordID) < BigInt(b.due.recordID) ? -1 : 1);
}

export async function readBonusAllocations(tx, { receivableIds = null, saleId = null }) {
  if (!tx.query || (receivableIds && !receivableIds.length)) return [];
  requireThat(receivableIds !== null || validId(saleId), 'BONUS_ALLOCATION_SCOPE_REQUIRED', 'Укажите исходную продажу');
  const result = await tx.query(`SELECT id::text, client_id::text, branch_id::text, visit_id::text, sale_id::text,
      sale_item_id::text, receivable_id::text, card_id::text, entry_id::text, amount_minor::text, effective_at,
      operation_id::text, reverses_id::text, refund_item_id::text
    FROM public.epilaniya_bonus_allocations
    WHERE network_id = $1 AND ($2::bigint[] IS NULL OR receivable_id = ANY($2))
      AND ($3::bigint IS NULL OR sale_id = $3) ORDER BY id`, [tx.networkId, receivableIds, saleId]);
  return result.rows;
}

async function readPaymentRows(tx, visit) {
  return (await tx.query(`SELECT a.card_id::text AS "cardId", a.entry_id::text AS "entryId",
      a.operation_id::text AS "operationId", sum(a.amount_minor)::text AS "amountMinor",
      sum(COALESCE((SELECT sum(r.amount_minor) FROM public.epilaniya_bonus_allocations r
        WHERE r.network_id=a.network_id AND r.reverses_id=a.id), 0))::text AS "restoredMinor"
    FROM public.epilaniya_bonus_allocations a
    WHERE a.network_id=$1 AND a.visit_id=$2 AND a.client_id=$3 AND a.branch_id=$4 AND a.reverses_id IS NULL
    GROUP BY a.card_id, a.entry_id, a.operation_id ORDER BY min(a.id)`,
  [tx.networkId, visit.recordID, visit.client_id, visit.branch_id])).rows;
}

export async function restoreBonusAllocations(tx, actor, legs, refundItemId) {
  if (!legs.length) return;
  const first = legs[0].original;
  const at = new Date().toISOString();
  const entryByCard = new Map();
  for (const cardId of new Set(legs.map(leg => leg.original.card_id))) {
    const total = legs.filter(leg => leg.original.card_id === cardId).reduce((sum, leg) => sum + leg.amount, 0n);
    await postExpiredBonusLots(tx, actor, cardId, first.branch_id, { asOf: at });
    const entry = (await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
      (network_id, card_id, branch_id, kind, amount_minor, effective_at, actor_id, reason,
        operation_id, source_system, source_tenant, source_type, source_payload)
      VALUES ($1,$2,$3,'reversal',$4,$5,$6,'Возврат бонусов за услугу',$7,'crm','native',$8,$9::jsonb)
      RETURNING id::text`, [tx.networkId, cardId, first.branch_id, total.toString(), at, actor.id, tx.operationId,
    `refund_restore:${refundItemId}`, JSON.stringify({ visitId: first.visit_id, refundItemId })])).rows[0];
    entryByCard.set(cardId, entry.id);
  }
  for (const { original, amount } of legs) {
    await tx.query(`INSERT INTO public.epilaniya_bonus_allocations
      (network_id, client_id, branch_id, visit_id, sale_id, sale_item_id, receivable_id,
        card_id, entry_id, amount_minor, effective_at, operation_id, reverses_id, refund_item_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
      tx.networkId, original.client_id, original.branch_id, original.visit_id, original.sale_id,
      original.sale_item_id, original.receivable_id, original.card_id, entryByCard.get(original.card_id),
      amount.toString(), at, tx.operationId, original.id, refundItemId,
    ]);
  }
}

export async function readVisitBonuses(tx, actor, visit, { hasSale }) {
  if (!tx.query) return { bonusCards: [], bonusPayments: [] };
  const cards = await visitBonusCards(tx, visit);
  if (!cards.length && !hasSale) return { bonusCards: [], bonusPayments: [] };
  const payments = hasSale ? await readPaymentRows(tx, visit) : [];
  const canApply = actor.allowedActions.includes(hasSale ? 'WF-09' : 'WF-08');
  if (!canApply || !cards.length) return { bonusCards: [], bonusPayments: payments };
  const targets = hasSale ? await postedTargets(tx, visit) :
    (await tx.list('visit_items', { where: { visit_id: visit.recordID }, limit: 1000 }))
      .filter(line => !line.client_product_unit_id && (line.service_id || line.retail_item_id))
      .map(line => ({ kind: line.service_id ? 'service' : 'retail',
        catalogId: line.retail_item_id,
        priceMinor: line.final_amount_minor ?? '0', outstandingMinor: line.final_amount_minor ?? '0' }));
  const bonusCards = cards.flatMap(({ card, policy }) => {
    const paid = payments.filter(row => row.cardId === card.id)
      .reduce((sum, row) => sum + integer(row.amountMinor) - integer(row.restoredMinor), 0n);
    const { maximum } = bonusRedemptionLimit(policy, integer(card.balance), targets, paid);
    return maximum > 0n ? [{ cardId: card.id, name: card.name, number: card.number,
      balanceMinor: card.balance, maximumMinor: maximum.toString() }] : [];
  });
  return { bonusCards, bonusPayments: payments };
}

export async function settleVisitBonus(tx, actor, visit, value, { saleId, guardPostingDate }) {
  const bonus = validateVisitBonus(value);
  const amount = positive(bonus.amountMinor);
  requireBranch(actor, visit.branch_id);
  requireRecord(actor, visit);
  requireThat(validId(tx.operationId), 'BONUS_OPERATION_REQUIRED', 'Нужна бизнес-операция оплаты', 500);
  const client = await tx.get('clients', visit.client_id);
  requireRecord(actor, client);
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен', 409);
  const at = new Date().toISOString();
  await guardPostingDate(tx, at, visit.branch_id);
  const chosen = (await visitBonusCards(tx, visit, at)).find(({ card }) => card.id === bonus.cardId);
  requireThat(chosen, 'VISIT_BONUS_CARD_UNAVAILABLE', 'Карта недоступна для оплаты в этом филиале', 409);
  await postExpiredBonusLots(tx, actor, bonus.cardId, visit.branch_id, { lots: chosen.expired });
  const targets = await postedTargets(tx, visit, saleId);
  const paid = saleId ? (await readBonusAllocations(tx, { saleId })).filter(row => row.card_id === bonus.cardId)
    .reduce((sum, row) => sum + (row.reverses_id ? -1n : 1n) * integer(row.amount_minor), 0n) :
    (await readPaymentRows(tx, visit)).filter(row => row.cardId === bonus.cardId)
      .reduce((sum, row) => sum + integer(row.amountMinor) - integer(row.restoredMinor), 0n);
  const { allowed, maximum } = bonusRedemptionLimit(chosen.policy, integer(chosen.card.balance), targets, paid);
  requireThat(amount <= maximum, 'VISIT_BONUS_AMOUNT_EXCESS', 'Сумма превышает доступное списание бонусов', 409,
    { maximumMinor: maximum.toString() });
  const entry = (await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
    (network_id, card_id, branch_id, kind, amount_minor, effective_at, actor_id, reason,
      operation_id, source_system, source_tenant, source_type, source_payload)
    VALUES ($1,$2,$3,'debit',$4,$5,$6,$7,$8,'crm','native','redemption',$9::jsonb)
    RETURNING id::text`, [tx.networkId, bonus.cardId, visit.branch_id, (-amount).toString(), at, actor.id,
  visit.recordID ? 'Оплата визита' : 'Оплата продажи', tx.operationId,
  JSON.stringify({ visitId: visit.recordID ?? null, saleId: saleId ?? null, policyId: chosen.policy.id,
    policyVersion: chosen.policy.version })])).rows[0];
  let remaining = amount;
  for (const { due, sale, item } of allowed) {
    const part = min(remaining, integer(due.outstanding_minor));
    if (part <= 0n) continue;
    requireRecord(actor, due);
    await tx.query(`INSERT INTO public.epilaniya_bonus_allocations
      (network_id, client_id, branch_id, visit_id, sale_id, sale_item_id, receivable_id,
        card_id, entry_id, amount_minor, effective_at, operation_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [tx.networkId, visit.client_id, visit.branch_id, visit.recordID, sale.recordID, item.recordID,
      due.recordID, bonus.cardId, entry.id, part.toString(), at, tx.operationId]);
    const covered = integer(due.bonus_covered_minor ?? 0) + part;
    await tx.update('receivables', due.recordID, certificateReceivableState(due, { bonus: covered }),
      { expectedRevision: due.revision });
    remaining -= part;
  }
  requireThat(remaining === 0n, 'VISIT_BONUS_ALLOCATION_FAILED', 'Не удалось зачесть бонусы по позициям визита', 409);
  return { cardId: bonus.cardId, amountMinor: bonus.amountMinor, visitId: visit.recordID ?? null, clientId: visit.client_id,
    branchId: visit.branch_id, operationId: tx.operationId, entryId: entry.id };
}

export async function refreshVisitBonusAccrual(tx, actor, visit) {
  if (!tx.query || !visit?.client_id || visit.source_legacy_visit_id) return;
  const at = new Date().toISOString();
  const cardPolicies = await visitBonusCards(tx, visit, at);
  if (!cardPolicies.length) return;

  const history = (await tx.query(`SELECT e.id::text, e.card_id::text, e.amount_minor::text, e.source_type, e.source_payload
    FROM public.epilaniya_client_bonus_entries e
    JOIN public.epilaniya_client_bonus_cards c ON c.network_id=e.network_id AND c.id=e.card_id
    WHERE e.network_id=$1 AND c.client_id=$2 AND e.source_system='crm'
      AND e.source_type IN ('accrual','accrual_reversal') AND e.source_payload->>'visitId'=$3
    ORDER BY e.id`, [tx.networkId, visit.client_id, visit.recordID])).rows;
  const first = history[0];
  if (!first && !cardPolicies.some(({ policy }) => policy.accrual_program)) return;
  const chosen = first ? cardPolicies.find(({ card }) => card.id === first.card_id) :
    cardPolicies.find(({ policy }) => policy.accrual_program);
  if (!chosen) return;
  const { card, policy } = chosen;
  await postExpiredBonusLots(tx, actor, card.id, visit.branch_id, { lots: chosen.expired });
  const program = first?.source_payload.program ?? policy.accrual_program;
  if (!program) return;
  requireThat(history.every(row => row.card_id === card.id), 'BONUS_ACCRUAL_RECONCILIATION_REQUIRED',
    'Начисления по визиту требуют сверки', 409);
  const serviceIds = new Set((await postedTargets(tx, visit)).filter(row => row.kind === 'service')
    .map(({ due }) => due.recordID));
  if (!serviceIds.size && !history.length) return;
  const money = new Map();
  let paid = 0n;
  for (const dueId of serviceIds) {
    const allocations = await tx.list('payment_allocations', { where: { receivable_id: dueId }, limit: 1001 });
    requireThat(allocations.length < 1001, 'BONUS_ACCRUAL_RECONCILIATION_REQUIRED', 'Слишком много оплат по услуге', 409);
    for (const allocation of allocations) {
      const movement = money.get(allocation.money_movement_id) ?? await tx.get('money_movements', allocation.money_movement_id);
      money.set(movement.recordID, movement);
      if (movement.network_id !== tx.networkId || movement.client_id !== visit.client_id || movement.kind !== 'receipt' ||
        movement.state !== 'posted' || movement.visit_id !== visit.recordID || movement.affects_client_balance === false) continue;
      paid += (allocation.reverses_id ? -1n : 1n) * positive(allocation.amount_minor);
    }
  }
  requireThat(paid >= 0n, 'BONUS_ACCRUAL_RECONCILIATION_REQUIRED', 'Оплата услуг требует сверки', 409);
  const previous = history.reduce((sum, row) => sum + integer(row.amount_minor), 0n);
  const earned = bonusAccrualAmount(program, paid);
  const delta = earned - previous;
  if (!delta) return;
  if (delta < 0n) {
    const creditIds = history.filter(row => row.source_type === 'accrual').map(row => row.id);
    const expired = (await tx.query(`SELECT 1 FROM public.epilaniya_client_bonus_entries
      WHERE network_id=$1 AND card_id=$2 AND source_system='crm' AND source_type LIKE 'lot-expiry:%'
        AND source_payload->>'creditEntryId'=ANY($3::text[]) LIMIT 1`, [tx.networkId, card.id, creditIds])).rows[0];
    requireThat(!expired, 'BONUS_ACCRUAL_RECONCILIATION_REQUIRED',
      'Начисленные за этот визит бонусы уже сгорели. Возврат требует сверки', 409);
  }
  const payload = { visitId: visit.recordID, program, programId: program.sourceProgramId,
    policyId: first?.source_payload.policyId ?? policy.id,
    policyVersion: first?.source_payload.policyVersion ?? policy.version,
    paidMinor: paid.toString(), earnedMinor: earned.toString() };
  await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
    (network_id, card_id, branch_id, kind, amount_minor, effective_at, actor_id, reason,
      operation_id, source_system, source_tenant, source_type, source_payload)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'crm','native',$10,$11::jsonb)`, [
    tx.networkId, card.id, visit.branch_id, delta > 0n ? 'credit' : 'reversal', delta.toString(), at, actor.id,
    delta > 0n ? 'Начисление за оплату визита' : 'Пересчёт бонусов после возврата',
    tx.operationId, delta > 0n ? 'accrual' : 'accrual_reversal', JSON.stringify(payload),
  ]);
}
