import { allBranches } from '../access/access-policy.mjs';
import { hasRole, readPolicy } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';

const maxId = 9223372036854775807n;
const maxRows = 10_000;
const maxBytes = 2 * 1024 * 1024;
const queryKeys = new Set(['networkId', 'from', 'to', 'cardId']);
const referenceKeys = [
  ['programId', 'source_program_id'],
  ['visitId', 'source_visit_id'],
  ['itemRecordId', 'source_record_id'],
  ['originalOperationId', 'source_original_operation_id'],
  ['goodsTransactionId', 'source_goods_transaction_id'],
  ['servicesTransactionId', 'source_services_transaction_id'],
];
const columns = [
  'network_id', 'client_id', 'card_id', 'card_type', 'card_status', 'card_source_system',
  'card_source_tenant', 'source_card_id', 'source_card_type_id', 'entry_id', 'effective_at_utc',
  'branch_id', 'kind', 'amount_minor', 'operation_id', 'entry_source_system', 'entry_source_tenant',
  'source_reference', 'source_type', ...referenceKeys.map(([, column]) => column),
];

const isId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= maxId;
function isDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseClientBonusExportQuery(params) {
  const seen = new Set();
  for (const key of params.keys()) {
    requireThat(queryKeys.has(key) && !seen.has(key),
      'CLIENT_BONUS_EXPORT_QUERY_INVALID', 'Неизвестный или повторяющийся параметр выгрузки');
    seen.add(key);
  }
  const networkId = params.get('networkId');
  const from = params.get('from');
  const to = params.get('to');
  const cardId = params.get('cardId');
  requireThat(isId(networkId) && (cardId === null || isId(cardId)) &&
    isDate(from) && isDate(to) && from < to,
  'CLIENT_BONUS_EXPORT_QUERY_INVALID', 'Укажите сеть и период выгрузки в формате ГГГГ-ММ-ДД');
  return { networkId, from, to, cardId };
}

function cell(value, isAmount = false) {
  if (value == null) return '';
  let text = String(value);
  const numericAmount = isAmount && /^(?:0|-?[1-9]\d{0,14})$/.test(text);
  if (!numericAmount && /^(?:[\s\p{Cf}\p{Cc}])*[=+\-@\t\r\n＝＋－＠]/u.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function exportClientBonusLedger(tx, actor, query) {
  requireThat(query.networkId === tx.networkId && actor.networkId === tx.networkId,
    'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  requireThat(allBranches(actor), 'BRANCH_FORBIDDEN', 'Для выгрузки бонусов нужен доступ ко всей сети', 403);
  if (!hasRole(actor, 'owner')) readPolicy(actor, 'clients');

  const references = referenceKeys.map(([key, column]) =>
    `CASE WHEN entry.source_payload->>'${key}' ~ '^[1-9][0-9]{0,18}$'
      THEN entry.source_payload->>'${key}' END AS ${column}`).join(',\n');
  const args = [tx.networkId, `${query.from}T00:00:00Z`, `${query.to}T00:00:00Z`, maxRows + 1];
  const cardFilter = query.cardId === null ? '' : 'AND entry.card_id = $5';
  if (query.cardId !== null) args.push(query.cardId);
  const { rows } = await tx.query(`SELECT
      entry.network_id::text, card.client_id::text, entry.card_id::text,
      card.type AS card_type, card.status AS card_status,
      card.source_system AS card_source_system, card.source_tenant AS card_source_tenant,
      card.source_card_id, card.source_card_type_id, entry.id::text AS entry_id,
      to_char(entry.effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_at_utc,
      entry.branch_id::text, entry.kind, entry.amount_minor::text, entry.operation_id::text,
      entry.source_system AS entry_source_system, entry.source_tenant AS entry_source_tenant,
      entry.source_reference, entry.source_type, ${references}
    FROM public.epilaniya_client_bonus_entries AS entry
    JOIN public.epilaniya_client_bonus_cards AS card
      ON card.network_id = entry.network_id AND card.id = entry.card_id
    WHERE entry.network_id = $1 AND entry.effective_at >= $2 AND entry.effective_at < $3 ${cardFilter}
    ORDER BY entry.effective_at, entry.id LIMIT $4`, args);
  requireThat(rows.length <= maxRows, 'CLIENT_BONUS_EXPORT_TOO_LARGE',
    'В выгрузке больше 10 000 операций. Укажите меньший период или выберите карту.', 413);
  const body = columns.join(',') + '\r\n' + rows.map(row =>
    columns.map(column => cell(row[column], column === 'amount_minor')).join(',') + '\r\n').join('');
  requireThat(Buffer.byteLength(body, 'utf8') <= maxBytes, 'CLIENT_BONUS_EXPORT_TOO_LARGE',
    'Выгрузка больше 2 МБ. Укажите меньший период или выберите карту.', 413);
  return { filename: `bonus-ledger-${query.from}-${query.to}.csv`, body, rowCount: rows.length };
}
