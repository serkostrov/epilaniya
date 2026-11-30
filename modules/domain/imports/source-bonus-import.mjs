import { allBranches } from '../access/access-policy.mjs';
import { authorizeCommand, requireRecord, requireRole } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { verifyMigrationBackup } from './migration-backup.mjs';
import { digest } from '../store.mjs';

export const BONUS_IMPORT_VERSION = 'yclients-bonuses-v1';
export const BONUS_IMPORT_MODULE = 'yclients_bonus_cards';

const cardTypes = new Map([
  ['35906', 'БОНУСНЫЙ СЧЕТ'],
  ['35903', 'КЛУБНАЯ КАРТА'],
]);
const sourceBranches = new Set(['641454', '705004', '710247', '1039752']);
const entryTypes = new Map([
  ['accrual', ['credit', 'Начисление по акции']],
  ['redemption', ['debit', 'Оплата бонусами']],
  ['manual_credit', ['credit', 'Ручное начисление']],
  ['manual_debit', ['debit', 'Ручное списание']],
  ['expiry', ['expiry', 'Сгорание бонусов']],
]);
const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const amount = value => typeof value === 'string' && /^(?:0|-?[1-9]\d{0,14})$/.test(value);
const instant = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value));
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, required, optional = []) => isObject(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const fail = (ok, code, message, status = 409) => requireThat(ok, code, message, status);
const valid = ok => fail(ok, 'BONUS_IMPORT_PACKET_INVALID', 'Некорректные данные карты или истории бонусов', 422);

export function authorizeBonusImport(tx, actor, request) {
  authorizeCommand(actor, 'WF-27');
  requireRole(actor, 'owner');
  fail(request.networkId === actor.networkId && request.networkId === tx.networkId,
    'NETWORK_FORBIDDEN', 'Неверная сеть', 403);
  fail(allBranches(actor), 'BRANCH_FORBIDDEN', 'Для импорта бонусов нужен доступ ко всей сети', 403);
}

function checkRow(row) {
  valid(fields(row, ['module', 'externalId', 'data']) && row.module === BONUS_IMPORT_MODULE && id(row.externalId));
  const data = row.data;
  valid(fields(data, ['cardTypeId', 'name', 'ownerKeys', 'reportedBalanceMinor',
    'entries', 'sourcePayload'], ['openingBalanceMinor']));
  const { cardTypeId, name, ownerKeys, reportedBalanceMinor, openingBalanceMinor, entries, sourcePayload } = data;
  const cutover = sourcePayload?.balanceMethod === 'cutover_reconciliation';
  const shared = ['balanceCapturedAt', 'closingEvidence'];
  const cardMetadata = ['cardNumber', 'createdLocal'];
  const balanceFields = cutover ? [...shared, 'balanceMethod', 'historyEvidence', 'historyCompleteThrough'] :
    [...shared, 'openingCapturedAt', 'openingEvidence'];
  valid(cardTypes.get(cardTypeId) === name && Array.isArray(ownerKeys) && ownerKeys.length > 0 && ownerKeys.length <= 16 &&
    ownerKeys.every(key => fields(key, ['branchSourceId', 'clientSourceId']) &&
      sourceBranches.has(key.branchSourceId) && id(key.clientSourceId)) &&
    new Set(ownerKeys.map(key => `${key.branchSourceId}:${key.clientSourceId}`)).size === ownerKeys.length &&
    amount(reportedBalanceMinor) && (cutover ? !Object.hasOwn(data, 'openingBalanceMinor') : amount(openingBalanceMinor)) &&
    Array.isArray(entries) && entries.length <= 1000 && fields(sourcePayload, balanceFields, cardMetadata) &&
    instant(sourcePayload.balanceCapturedAt) &&
    (cutover ? instant(sourcePayload.historyCompleteThrough) : instant(sourcePayload.openingCapturedAt)) &&
    [cutover ? sourcePayload.historyEvidence : sourcePayload.openingEvidence, sourcePayload.closingEvidence].every(sha =>
      typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha)) &&
    (!Object.hasOwn(sourcePayload, 'cardNumber') || typeof sourcePayload.cardNumber === 'string' && /^\d{1,80}$/.test(sourcePayload.cardNumber)) &&
    (!Object.hasOwn(sourcePayload, 'createdLocal') || typeof sourcePayload.createdLocal === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(sourcePayload.createdLocal)));
  const seen = new Set();
  let sum = BigInt(openingBalanceMinor ?? '0');
  const openingAt = cutover ? -Infinity : Date.parse(sourcePayload.openingCapturedAt);
  const closingAt = Date.parse(sourcePayload.balanceCapturedAt);
  valid(openingAt <= closingAt && closingAt <= Date.now() &&
    (!cutover || Date.parse(sourcePayload.historyCompleteThrough) >= closingAt &&
      Date.parse(sourcePayload.historyCompleteThrough) <= Date.now()));
  for (const entry of entries) {
    valid(fields(entry, ['sourceReference', 'sourceType', 'kind', 'amountMinor', 'effectiveAt', 'sourcePayload']));
    const type = entryTypes.get(entry.sourceType);
    valid(id(entry.sourceReference) && !seen.has(entry.sourceReference) && type?.[0] === entry.kind &&
      amount(entry.amountMinor) && instant(entry.effectiveAt) &&
      Date.parse(entry.effectiveAt) > openingAt && Date.parse(entry.effectiveAt) <= closingAt);
    valid(fields(entry.sourcePayload, [], ['programId', 'visitId', 'originalOperationId', 'itemId',
      'itemTypeId', 'itemRecordId', 'servicesTransactionId', 'goodsTransactionId', 'branchSourceId',
      'operationStatus', 'typeId', 'isDiscount', 'isLoyaltyWithdraw']) &&
      Object.entries(entry.sourcePayload).every(([key, value]) =>
        key === 'branchSourceId' ? sourceBranches.has(value) :
          ['isDiscount', 'isLoyaltyWithdraw'].includes(key) ? typeof value === 'boolean' : id(value)));
    const delta = BigInt(entry.amountMinor);
    valid(entry.kind === 'credit' ? delta > 0n : entry.kind === 'expiry' ? delta <= 0n : delta < 0n);
    seen.add(entry.sourceReference);
    sum += delta;
  }
  const difference = BigInt(reportedBalanceMinor) - sum;
  return {
    balanceMatches: cutover ? amount(difference.toString()) : difference === 0n,
    balanceAdjustment: cutover ? difference.toString() : openingBalanceMinor,
    balanceEffectiveAt: cutover ? sourcePayload.balanceCapturedAt : sourcePayload.openingCapturedAt,
  };
}

async function findOwner(tx, ownerKeys) {
  const links = [];
  for (const key of ownerKeys) {
    const scope = { entity_kind: 'clients', target_module: 'clients' };
    const matches = await tx.list('external_ids', { where: {
      ...scope, source_system: 'yclients', source_tenant: key.branchSourceId, external_id: key.clientSourceId,
    }, limit: 2 });
    if (!matches.length) matches.push(...await tx.list('external_ids', { where: {
      ...scope, source_system: 'amocrm', source_tenant: 'epilaniya:amocrm:main',
      external_id: `yc-client-id-from-amo:${key.clientSourceId}`,
    }, limit: 2 }));
    if (!matches.length) return { code: 'BONUS_IMPORT_CLIENT_MAPPING_REQUIRED' };
    if (matches.length !== 1) return { code: 'BONUS_IMPORT_CLIENT_MAPPING_CONFLICT' };
    links.push(matches[0]);
  }
  if (new Set(links.map(link => link.target_record_id)).size !== 1) {
    return { code: 'BONUS_IMPORT_CLIENT_MAPPING_CONFLICT' };
  }
  return { clientId: links[0].target_record_id, links: links.map(link => [link.recordID, link.revision]) };
}

async function inspect(tx, actor, request) {
  const issues = [], state = [], seenCards = new Set(), seenEntries = new Set(), branches = new Map();
  for (const [index, row] of request.records.entries()) {
    const checked = checkRow(row);
    valid(!seenCards.has(row.externalId));
    seenCards.add(row.externalId);
    for (const entry of row.data.entries) {
      valid(!seenEntries.has(entry.sourceReference));
      seenEntries.add(entry.sourceReference);
      const branchKey = entry.sourcePayload.branchSourceId;
      if (branchKey && !branches.has(branchKey)) {
        const matches = await tx.list('branches', { where: { code: `YC-${branchKey}` }, limit: 2 });
        if (matches.length === 1) requireRecord(actor, matches[0]);
        branches.set(branchKey, matches.length === 1 ? matches[0].recordID : null);
      }
    }
    const owner = await findOwner(tx, row.data.ownerKeys);
    const branchMissing = row.data.entries.some(entry => {
      const key = entry.sourcePayload.branchSourceId;
      return key && !branches.get(key);
    });
    const code = !checked.balanceMatches ? 'BONUS_IMPORT_BALANCE_MISMATCH' :
      branchMissing ? 'BONUS_IMPORT_BRANCH_MAPPING_REQUIRED' : owner.code;
    if (code) issues.push({ row: index, code });
    state.push({ owner, balanceAdjustment: checked.balanceAdjustment, balanceEffectiveAt: checked.balanceEffectiveAt });
  }
  const conflicts = new Set();
  if (seenEntries.size) {
    const existingEntries = (await tx.query(`SELECT e.source_reference, c.source_card_id
      FROM public.epilaniya_client_bonus_entries e
      JOIN public.epilaniya_client_bonus_cards c ON c.network_id = e.network_id AND c.id = e.card_id
      WHERE e.network_id = $1 AND e.source_system = 'yclients' AND e.source_tenant = $2
        AND e.source_reference = ANY($3::text[])`, [tx.networkId, request.sourceTenant, [...seenEntries]])).rows;
    const importedCards = new Map(existingEntries.map(entry => [entry.source_reference, entry.source_card_id]));
    for (const [index, row] of request.records.entries()) {
      if (row.data.entries.some(entry => importedCards.has(entry.sourceReference) &&
        importedCards.get(entry.sourceReference) !== row.externalId)) conflicts.add(index);
    }
  }
  for (const index of conflicts) issues.push({ row: index, code: 'BONUS_IMPORT_OPERATION_CONFLICT' });
  for (const clientId of [...new Set(state.map(item => item.owner.clientId).filter(Boolean))].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : 1)) {
    await tx.lock(`client:${tx.networkId}:${clientId}`);
  }
  for (const [index, row] of request.records.entries()) {
    const item = state[index];
    if (!item.owner.clientId) continue;
    const currentOwner = await findOwner(tx, row.data.ownerKeys);
    if (digest(currentOwner) !== digest(item.owner)) {
      issues.push({ row: index, code: 'BONUS_IMPORT_CLIENT_MAPPING_CONFLICT' });
      continue;
    }
    const client = await tx.get('clients', item.owner.clientId, { lock: true });
    requireRecord(actor, client);
    item.clientRevision = client.revision;
    if (!client.active || client.merged_into_id) issues.push({ row: index, code: 'BONUS_IMPORT_CLIENT_INACTIVE' });
    const existing = (await tx.query(`SELECT client_id::text, status, source_payload->>'importFingerprint' AS fingerprint
      FROM public.epilaniya_client_bonus_cards
      WHERE network_id = $1 AND source_system = 'yclients' AND source_tenant = $2 AND source_card_id = $3`,
    [tx.networkId, request.sourceTenant, row.externalId])).rows[0];
    item.fingerprint = digest(row);
    item.existing = existing ?? null;
    const native = (await tx.query(`SELECT 1 FROM public.epilaniya_client_bonus_cards card
      JOIN public.epilaniya_client_bonus_card_policy policy ON policy.network_id = card.network_id
        AND policy.card_type_id = card.source_card_type_id
      WHERE card.network_id = $1 AND card.client_id = $2
        AND card.source_system = 'crm' AND card.source_tenant = 'native'
        AND policy.source_system = 'yclients' AND policy.source_tenant = $3 AND policy.source_type_id = $4
      LIMIT 1`, [tx.networkId, client.recordID, request.sourceTenant, row.data.cardTypeId])).rows[0];
    if (native) issues.push({ row: index, code: 'BONUS_IMPORT_NATIVE_CARD_EXISTS' });
    if (existing && (existing.client_id !== client.recordID || existing.fingerprint !== item.fingerprint ||
      existing.status !== 'active')) issues.push({ row: index, code: 'BONUS_IMPORT_CARD_CONFLICT' });
  }
  return { issues, state, branches };
}

export async function importSourceBonuses(tx, actor, request, { verified, verifyBackup = verifyMigrationBackup } = {}) {
  authorizeBonusImport(tx, actor, request);
  valid(request.networkId === tx.networkId && request.sourceSystem === 'yclients' &&
    request.sourceTenant === '624783' && request.mappingVersion === BONUS_IMPORT_VERSION &&
    ['preview', 'apply'].includes(request.mode) && Array.isArray(request.records) &&
    request.records.length >= 1 && request.records.length <= 100 && verified?.packetHash === digest(request.records));
  const verifiedHashes = new Set(verified.files.map(file => file.sha256));
  for (const row of request.records) {
    const evidence = row?.data?.sourcePayload;
    const cutover = evidence?.balanceMethod === 'cutover_reconciliation';
    fail(verifiedHashes.has(cutover ? evidence?.historyEvidence : evidence?.openingEvidence) &&
      verifiedHashes.has(evidence?.closingEvidence),
    'BONUS_IMPORT_EVIDENCE_REQUIRED', 'Приложите подтверждения истории и остатков бонусов', 422);
  }
  const { issues, state, branches } = await inspect(tx, actor, request);
  const previewHash = digest({ networkId: tx.networkId, checksums: request.checksums,
    sourceFileIds: request.sourceFileIds, records: request.records, state, branches: [...branches] });
  const counts = { cards: request.records.length, entries: request.records.reduce((sum, row) => sum + row.data.entries.length, 0) };
  const skipped = state.filter(row => row.existing).length;
  if (request.mode === 'preview') return { previewHash, issues, counts, inserted: 0, skipped };
  fail(request.confirm === true && request.previewHash === previewHash, 'IMPORT_PREVIEW_CHANGED',
    'Состояние импорта изменилось, повторите предпросмотр');
  fail(!issues.length, 'IMPORT_HAS_ISSUES', 'Устраните расхождения в картах бонусов', 422);
  if (skipped === request.records.length) return { previewHash, issues, counts, inserted: 0, skipped };
  verifyBackup(request.backupReference);
  const run = await tx.create('import_runs', {
    source_system: 'yclients', source_files: request.sourceFileIds, source_checksums_json: request.checksums,
    mapping_version: request.mappingVersion, mode: 'apply', state: 'succeeded', counts_json: counts, issues_json: [],
    backup_reference: request.backupReference, approved_by: actor.id, started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
  }, { audit: true });
  for (const [index, row] of request.records.entries()) {
    const item = state[index];
    if (item.existing) continue;
    const data = row.data;
    const cutover = data.sourcePayload.balanceMethod === 'cutover_reconciliation';
    const payload = { ...data.sourcePayload, importRunId: run.recordID, importFingerprint: item.fingerprint,
      reportedBalanceMinor: data.reportedBalanceMinor, balanceAdjustmentMinor: item.balanceAdjustment,
      ...(!cutover && { openingBalanceMinor: data.openingBalanceMinor }) };
    const card = (await tx.query(`INSERT INTO public.epilaniya_client_bonus_cards
      (network_id, client_id, type, name, status, source_system, source_tenant, source_card_id, source_card_type_id, source_payload)
      VALUES ($1,$2,'bonus',$3,'active','yclients',$4,$5,$6,$7::jsonb) RETURNING id::text`,
    [tx.networkId, item.owner.clientId, data.name, request.sourceTenant, row.externalId, data.cardTypeId, JSON.stringify(payload)])).rows[0];
    const entries = data.entries.map(entry => ({
      ...entry,
      branchId: branches.get(entry.sourcePayload.branchSourceId) ?? null,
      reason: entryTypes.get(entry.sourceType)[1],
    }));
    if (item.balanceAdjustment !== '0') entries.push({
      branchId: null, kind: 'opening', amountMinor: item.balanceAdjustment, effectiveAt: item.balanceEffectiveAt,
      reason: cutover ? 'Сверка остатка при переносе' : 'Подтверждённый начальный остаток',
      sourceReference: `${cutover ? 'cutover' : 'opening'}:${row.externalId}`,
      sourceType: cutover ? 'cutover_reconciliation' : 'opening',
      sourcePayload: cutover ? {
        closingEvidence: data.sourcePayload.closingEvidence,
        historyEvidence: data.sourcePayload.historyEvidence,
        reportedBalanceMinor: data.reportedBalanceMinor,
      } : { evidence: data.sourcePayload.openingEvidence },
    });
    await tx.query(`INSERT INTO public.epilaniya_client_bonus_entries
      (network_id, card_id, branch_id, kind, amount_minor, effective_at, reason,
       source_system, source_tenant, source_reference, source_type, source_payload)
      SELECT $1, $2, e."branchId", e.kind, e."amountMinor", e."effectiveAt", e.reason, 'yclients',
        $3, e."sourceReference", e."sourceType", e."sourcePayload"
      FROM jsonb_to_recordset($4::jsonb) AS e("branchId" bigint, kind text, "amountMinor" bigint,
        "effectiveAt" timestamptz, reason text, "sourceReference" text, "sourceType" text, "sourcePayload" jsonb)`,
    [tx.networkId, card.id, request.sourceTenant, JSON.stringify(entries)]);
  }
  return { run, previewHash, issues, counts, inserted: request.records.length - skipped, skipped };
}
