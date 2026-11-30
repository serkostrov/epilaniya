import { requireThat } from '../errors.mjs';
import { integer } from '../math.mjs';
import { sourceLocalToInstant } from '../imports/source-visit-plan.mjs';

const dayMs = 86_400_000;
const isoDay = day => new Date(day * dayMs).toISOString().slice(0, 10);
const expiryReference = id => `lot-expiry:${id}`;
const expiryReason = days => days ? `Истёк срок действия бонусов: ${days} дней без визита` : 'Истёк срок действия бонусов';

// Issuance pins the inactivity rule. Legacy native cards without that snapshot use the policy on the issue date.
const issuedPolicy = `SELECT p.enabled, p.card_inactive_days FROM public.epilaniya_client_bonus_card_policy p
  WHERE p.network_id=card.network_id AND p.card_type_id=card.source_card_type_id
    AND card.source_system='crm' AND card.source_tenant='native'
    AND p.effective_at<=$3::timestamptz
    AND (CASE WHEN jsonb_typeof(card.source_payload->'issue'->'policyVersion')='number'
        AND card.source_payload->'issue'->>'policyVersion' ~ '^[1-9][0-9]{0,9}$'
      THEN p.version::text=card.source_payload->'issue'->>'policyVersion'
      ELSE p.effective_at<=card.created_at END)
  ORDER BY p.effective_at DESC LIMIT 1`;

export function bonusLotExpiry(effectiveAt, months) {
  if (!Number.isSafeInteger(months) || months < 1 || months > 999) return null;
  const date = new Date(effectiveAt);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.toISOString();
}

function inactivityDeadlines(entries, asOf, { issuedAt, attendedAt, days, timezone }) {
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayOf = at => Date.parse(`${calendar.format(new Date(at))}T00:00:00Z`) / dayMs;
  const issuedDay = dayOf(issuedAt);
  const asOfDay = dayOf(asOf);
  const visits = [...new Set(attendedAt.map(dayOf))].filter(day => day <= asOfDay).sort((a, b) => a - b);
  const deadlines = new Map();
  let pending = [];
  let visitIndex = 0;
  let deadline = issuedDay + days;
  while (visits[visitIndex] <= issuedDay) {
    if (visits[visitIndex] + days > issuedDay) deadline = visits[visitIndex] + days;
    visitIndex++;
  }
  const closeWindow = (day) => {
    if (day < deadline || !pending.length) return;
    const expiresAt = sourceLocalToInstant(`${isoDay(deadline)}T00:00:00`, timezone);
    for (const id of pending) deadlines.set(id, { expiresAt, inactiveDays: days });
    pending = [];
  };
  for (const entry of entries) {
    if (integer(entry.amount_minor) <= 0n) continue;
    const day = dayOf(entry.effective_at);
    while (visits[visitIndex] <= day) {
      closeWindow(visits[visitIndex]);
      deadline = visits[visitIndex++] + days;
    }
    closeWindow(day);
    // A credit granted after a lapse starts a new window, even before the client returns.
    if (day >= deadline) deadline = day + days;
    pending.push(entry.id);
  }
  while (visitIndex < visits.length) {
    closeWindow(visits[visitIndex]);
    deadline = visits[visitIndex++] + days;
  }
  closeWindow(asOfDay);
  return deadlines;
}

export function outstandingBonusLots(entries, asOf, inactivity = null) {
  const cardExpiry = inactivity ? inactivityDeadlines(entries, asOf, inactivity) : new Map();
  const lots = [];
  let shortfall = 0n;
  for (const entry of entries) {
    const amount = integer(entry.amount_minor);
    if (amount > 0n) {
      const settled = amount < shortfall ? amount : shortfall;
      shortfall -= settled;
      if (amount > settled) {
        const expiresAt = entry.source_system === 'crm' && entry.source_type === 'accrual' ?
          bonusLotExpiry(entry.effective_at, entry.source_payload?.program?.lotExpiresAfterMonths) : null;
        const inactive = cardExpiry.get(entry.id);
        lots.push({ id: entry.id, amount: amount - settled,
          scheduledExpiry: expiresAt,
          ...(inactive && (!expiresAt || inactive.expiresAt < expiresAt) ? inactive : { expiresAt }) });
      }
    } else if (amount < 0n) {
      let debit = -amount;
      const expiredId = entry.source_system === 'crm' && entry.source_type?.startsWith('lot-expiry:') ? entry.source_payload?.creditEntryId : null;
      const candidates = expiredId ? lots.filter(lot => lot.id === expiredId) :
        lots.filter(lot => !lot.expiresAt || Date.parse(lot.expiresAt) > Date.parse(entry.effective_at))
          .sort((a, b) => (a.scheduledExpiry ?? '9999').localeCompare(b.scheduledExpiry ?? '9999'));
      for (const lot of candidates) {
        const used = debit < lot.amount ? debit : lot.amount;
        lot.amount -= used;
        debit -= used;
        if (!debit) break;
      }
      shortfall += debit;
    }
  }
  return lots.filter(lot => lot.amount > 0n && lot.expiresAt && Date.parse(lot.expiresAt) <= asOf)
    .map(({ scheduledExpiry, ...lot }) => lot);
}

export async function expiredBonusLots(tx, cardId, asOf = new Date().toISOString()) {
  const { rows } = await tx.query(`SELECT entry.id::text, entry.amount_minor::text, entry.effective_at,
      entry.source_system, entry.source_type, entry.source_payload,
      card.created_at AS issued_at, card.client_id::text, policy.card_inactive_days
    FROM public.epilaniya_client_bonus_cards card
    LEFT JOIN LATERAL (${issuedPolicy}) policy ON policy.enabled
    JOIN public.epilaniya_client_bonus_entries entry ON entry.network_id=card.network_id AND entry.card_id=card.id
    WHERE card.network_id=$1 AND card.id=$2 AND entry.effective_at<=$3::timestamptz
      AND (policy.card_inactive_days IS NOT NULL OR EXISTS (
        SELECT 1 FROM public.epilaniya_client_bonus_entries native_entry
        WHERE native_entry.network_id=card.network_id AND native_entry.card_id=card.id AND native_entry.source_system='crm'
          AND native_entry.source_type='accrual'))
    ORDER BY entry.effective_at,entry.id`, [tx.networkId, cardId, asOf]);
  if (!rows.length) return [];
  const { issued_at, client_id, card_inactive_days } = rows[0];
  let inactivity = null;
  if (card_inactive_days) {
    const network = await tx.get('networks', tx.networkId);
    const visits = await tx.list('visits', { where: { client_id }, limit: 100_000 });
    requireThat(visits.length < 100_000, 'BONUS_VISIT_HISTORY_LIMIT', 'История визитов требует сверки', 409);
    const states = await tx.list('lifecycle_states', { where: { entity_kind: 'visit' }, limit: 1000 });
    requireThat(states.length < 1000, 'BONUS_VISIT_STATES_LIMIT', 'Статусы визитов требуют сверки', 409);
    const attended = new Set(states.filter(state => state.counts_as_attended).map(state => state.recordID));
    inactivity = { issuedAt: issued_at, days: card_inactive_days, timezone: network.timezone,
      attendedAt: visits.filter(visit => attended.has(visit.state_id)).map(visit => visit.starts_at) };
  }
  return outstandingBonusLots(rows, Date.parse(asOf), inactivity);
}

export async function postExpiredBonusLots(tx, actor, cardId, branchId, { lots, asOf } = {}) {
  for (const lot of lots ?? await expiredBonusLots(tx, cardId, asOf)) {
    await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
      (network_id,card_id,branch_id,kind,amount_minor,effective_at,actor_id,reason,operation_id,
       source_system,source_tenant,source_type,source_reference,source_payload)
      VALUES ($1,$2,$3,'expiry',$4,$5,$6,$7,$8,'crm','native',$9,$9,$10::jsonb)
      ON CONFLICT (network_id, source_system, source_tenant, source_reference)
        WHERE source_reference IS NOT NULL DO NOTHING`, [tx.networkId, cardId, branchId, (-lot.amount).toString(),
    lot.expiresAt, actor.id, expiryReason(lot.inactiveDays), tx.operationId, expiryReference(lot.id),
    JSON.stringify({ creditEntryId: lot.id, expiresAt: lot.expiresAt, inactiveDays: lot.inactiveDays })]);
  }
}

export async function postClientBonusExpiries(tx, actor, { client_id: clientId, branch_id: branchId }) {
  if (!clientId || !tx.operationId || !tx.query) return;
  const asOf = new Date().toISOString();
  const { rows } = await tx.query(`SELECT card.id::text
    FROM public.epilaniya_client_bonus_cards card
    JOIN LATERAL (${issuedPolicy}) policy ON policy.enabled AND policy.card_inactive_days IS NOT NULL
    WHERE card.network_id=$1 AND card.client_id=$2 AND card.status='active'
    ORDER BY card.id`, [tx.networkId, clientId, asOf]);
  for (const card of rows) await postExpiredBonusLots(tx, actor, card.id, branchId, { asOf });
}
