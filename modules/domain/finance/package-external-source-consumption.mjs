import {collectPackageRefreshV2} from './package-source-refresh-v2.mjs';
import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';

const FIELD = 'externalPackageBalanceV1';
const PROFILE = 'yclients-package-balance-refresh-v1';
const KEYS = ['version','profile','sourceTenant','sourceInstanceId','sourceKey','snapshotId',
  'productId','clientId','unitId','sourcePoolKey','originalOpeningQuantity','sourceRemainingQuantity',
  'localNetQuantity','overlapQuantity','baselineRemainingQuantity','remainingAfterQuantity',
  'issuedAfterQuantity','quantity','movementKind','occurredAt','movementId','importRunId','operationId',
  'evidenceSHA256','sourceRowSHA256','localHistorySHA256','sourceTransactionIds','localMovementIds'];
const QUANTITIES = ['originalOpeningQuantity','sourceRemainingQuantity','localNetQuantity',
  'overlapQuantity','baselineRemainingQuantity','remainingAfterQuantity','issuedAfterQuantity','quantity'];
const HASH = /^[a-f0-9]{64}$/;
const fail = ok => requireThat(ok, 'PACKAGE_EXTERNAL_SOURCE_BALANCE_INVALID',
  'Сверка исходного остатка абонемента требует проверки', 409);
const object = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const utc = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const absent = (row, fields) => fields.every(key => row[key] == null);
const retired = row => row._retired === true || row.deleted === true || row.archived === true ||
  ['deleted_at','deletedAt','_deletedAt','archived_at','archivedAt','_archivedAt'].some(key => row[key] != null);
const stable = value => Array.isArray(value) ? value.map(stable) : object(value) ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
const digest = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const ids = (values, limit = 10000) => Array.isArray(values) && values.length <= limit &&
  values.every(id) && new Set(values).size === values.length;

function exact(value, keys) {
  fail(object(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key)) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => Object.hasOwn(descriptor, 'value')));
}

function quantity(value, fixed = false) {
  fail(typeof value === 'string' && (fixed ? /^(?:0|[1-9][0-9]{0,3})\.[0-9]{4}$/ :
    /^(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,4})?$/).test(value));
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
}

const LOCAL_FIELDS = ['recordID','network_id','unit_id','kind','quantity','reverses_id',
  'service_delivery_id','visit_item_id','occurred_at','operation_id'];
const pick = (row, fields) => Object.fromEntries(fields.map(key => [key, row[key] ?? null]));

/** Canonical baseline facts only; audit/system metadata never changes this hash. */
export function packageLocalHistoryDigest(moves) {
  fail(Array.isArray(moves) && moves.every(row => object(row) && id(row.recordID)) &&
    new Set(moves.map(row => row.recordID)).size === moves.length);
  return digest(moves.map(row => pick(row, LOCAL_FIELDS)).sort((a, b) =>
    BigInt(a.recordID) < BigInt(b.recordID) ? -1 : BigInt(a.recordID) > BigInt(b.recordID) ? 1 : 0));
}

function signature(handle, row) {
  let fields;
  switch (handle) {
    case 'client_products': fields = ['recordID','network_id','client_id','kind','source_snapshot_id',
      'sale_item_id','certificate_source_snapshot_id','operation_id','issued_at','branch_id']; break;
    case 'client_product_units': fields = ['recordID','network_id','client_product_id','source_pool_key',
      'unit_kind','issued_quantity','remaining_quantity','issued_minor','remaining_minor','allocated_revenue_minor']; break;
    case 'product_movements': fields = [...LOCAL_FIELDS,'amount_minor','certificate_allocation_id','refund_item_id']; break;
    case 'source_package_snapshots': fields = ['recordID','network_id','client_id','branch_id',
      'source_system','source_tenant','source_instance_id','source_key','operation_id','captured_at',
      'import_run_id','link_status','balance_json']; break;
    case 'import_runs': fields = ['recordID','network_id','source_system','mapping_version','mode',
      'state','approved_by','backup_reference','source_files','source_checksums_json']; break;
    default: fail(false);
  }
  const result = {...pick(row, fields), retired: retired(row)};
  if (handle === 'client_products') {
    const config = row.configuration_snapshot_json;
    // Unrelated certificate/private metadata is deliberately not compared.
    if (object(config) && Object.hasOwn(config, FIELD)) result.marker = config[FIELD];
    if (object(config) && Object.hasOwn(config, 'externalPackageBalanceV2')) {result.markerV2 = config.externalPackageBalanceV2;result.rulesV2=config.rules??null;}
    if (row.source_snapshot_id != null || result.marker !== undefined) {
      result.origin = config?.origin ?? null;
      result.opening = config?.sourceOpening ?? null;
    }
  }
  if (handle === 'import_runs') {result.proof = row.counts_json?.packageBalanceRefresh ?? null;result.proofV2=row.counts_json?.packageBalanceRefreshV2??null;}
  return result;
}

function records(data, handle) {
  const result = new Map();
  for (const partition of [data, data.package_dependencies ?? {}]) {
    const rows = partition[handle] ?? [];
    fail(Array.isArray(rows));
    const seen = new Set();
    for (const row of rows) {
      fail(object(row) && id(row.recordID) && !seen.has(row.recordID)); seen.add(row.recordID);
      if (result.has(row.recordID)) fail(same(signature(handle, result.get(row.recordID)), signature(handle, row)));
      else result.set(row.recordID, row);
    }
  }
  return [...result.values()];
}

function localNet(moves, networkId, unitId, allById, externalId) {
  let consumed = 0n, restoredQuantity = 0n;
  const restored = new Set();
  for (const move of moves) {
    fail(!retired(move) && move.network_id === networkId && move.unit_id === unitId &&
      id(move.operation_id) && utc(move.occurred_at) &&
      absent(move, ['amount_minor','certificate_allocation_id']));
    const amount = quantity(move.quantity); fail(amount > 0n);
    if (move.kind === 'consume') {
      fail(move.reverses_id == null && id(move.service_delivery_id) && id(move.visit_item_id)); consumed += amount;
    } else {
      fail(move.kind === 'restore' && id(move.reverses_id) && move.reverses_id !== externalId && !restored.has(move.reverses_id));
      const original = allById.get(move.reverses_id);
      fail(original && original.kind === 'consume' && original.unit_id === unitId &&
        original.network_id === networkId && quantity(original.quantity) === amount &&
        moves.some(row => row.recordID === original.recordID));
      restored.add(original.recordID); restoredQuantity += amount;
    }
  }
  fail(consumed >= restoredQuantity);
  return consumed - restoredQuantity;
}

/**
 * Validates audited snapshot reconciliation, not inferred service deliveries or
 * per-transaction quantities. Full source rules remain the caller's obligation.
 * Requires complete unit ledgers and referenced runs/snapshots in each report
 * partition. Returned facts grant no revenue, sale, payment or attendance.
 */
function collectExternalPackageBalanceMovementsV1(data) {
  fail(object(data) && (data.package_dependencies == null || object(data.package_dependencies)));
  const products = records(data, 'client_products');
  const marked = products.filter(product => object(product.configuration_snapshot_json) &&
    Object.hasOwn(product.configuration_snapshot_json, FIELD));
  if (!marked.length) return new Map();
  const units = records(data, 'client_product_units'), sources = records(data, 'source_package_snapshots');
  const movements = records(data, 'product_movements'), runs = records(data, 'import_runs');
  const byMove = new Map(movements.map(row => [row.recordID, row]));
  const externalIds = new Set(), sourcePoolIds = new Set(), transactionOwners = new Map(), result = new Map();
  for (const product of marked) {
    const marker = product.configuration_snapshot_json[FIELD]; exact(marker, KEYS);
    fail(marker.version === 1 && marker.profile === PROFILE && marker.sourceTenant === '624783');
    for (const key of ['sourceInstanceId','snapshotId','productId','clientId','unitId','movementId','importRunId','operationId']) fail(id(marker[key]));
    fail(marker.sourceKey === `yclients:624783:package:${marker.sourceInstanceId}` &&
      typeof marker.sourcePoolKey === 'string' && marker.sourcePoolKey.length > 0 && marker.sourcePoolKey.length <= 200 &&
      utc(marker.occurredAt) && ['consume','issue'].includes(marker.movementKind) &&
      ['evidenceSHA256','sourceRowSHA256','localHistorySHA256'].every(key => typeof marker[key] === 'string' && HASH.test(marker[key])) &&
      ids(marker.sourceTransactionIds) && ids(marker.localMovementIds));
    fail(new Set([marker.productId,marker.unitId,marker.snapshotId,marker.movementId,marker.importRunId,marker.operationId]).size === 6);
    fail(!externalIds.has(marker.movementId) && !sourcePoolIds.has(`${marker.sourceKey}/${marker.sourcePoolKey}`));
    externalIds.add(marker.movementId); sourcePoolIds.add(`${marker.sourceKey}/${marker.sourcePoolKey}`);
    for (const transactionId of marker.sourceTransactionIds) {
      fail(!transactionOwners.has(transactionId) || transactionOwners.get(transactionId) === marker.sourceKey);
      transactionOwners.set(transactionId, marker.sourceKey);
    }
    const q = Object.fromEntries(QUANTITIES.map(key => [key, quantity(marker[key], true)]));
    fail(q.originalOpeningQuantity > 0n && q.quantity > 0n && q.overlapQuantity <= q.localNetQuantity &&
      q.baselineRemainingQuantity === q.originalOpeningQuantity - q.localNetQuantity &&
      q.remainingAfterQuantity === q.sourceRemainingQuantity - q.localNetQuantity + q.overlapQuantity);
    const delta = q.remainingAfterQuantity - q.baselineRemainingQuantity;
    fail(delta !== 0n && (delta > 0n ? marker.movementKind === 'issue' &&
      q.sourceRemainingQuantity > q.originalOpeningQuantity && q.overlapQuantity === 0n &&
      q.quantity === delta && q.issuedAfterQuantity === q.originalOpeningQuantity + delta :
      marker.movementKind === 'consume' && q.quantity === -delta &&
      q.issuedAfterQuantity === q.originalOpeningQuantity &&
      q.overlapQuantity <= q.originalOpeningQuantity - q.sourceRemainingQuantity));
    fail(q.remainingAfterQuantity <= q.issuedAfterQuantity);

    const config = product.configuration_snapshot_json;
    fail(!retired(product) && product.recordID === marker.productId && id(product.network_id) &&
      product.kind === 'package' && product.client_id === marker.clientId &&
      product.source_snapshot_id === marker.snapshotId && id(product.operation_id) &&
      config.origin === 'yclients_opening_v1' && config.sourceOpening?.sourceKey === marker.sourceKey &&
      config.sourceOpening.financialBasis === 'unresolved' &&
      absent(product, ['sale_item_id','certificate_source_snapshot_id']));
    fail(products.filter(row => row.source_snapshot_id === marker.snapshotId).length === 1);
    const source = sources.find(row => row.recordID === marker.snapshotId);
    fail(sources.filter(row => row.network_id === product.network_id &&
      (row.source_key === marker.sourceKey || row.source_tenant === marker.sourceTenant &&
        row.source_instance_id === marker.sourceInstanceId)).length === 1);
    fail(source && !retired(source) && source.network_id === product.network_id &&
      source.client_id === product.client_id && source.branch_id === product.branch_id &&
      source.source_system === 'yclients' && source.source_tenant === marker.sourceTenant &&
      source.source_instance_id === marker.sourceInstanceId && source.source_key === marker.sourceKey &&
      source.link_status === 'matched' && source.operation_id === product.operation_id &&
      utc(source.captured_at) && config.sourceOpening.asOf === source.captured_at &&
      product.issued_at === source.captured_at && Date.parse(marker.occurredAt) > Date.parse(source.captured_at) &&
      Array.isArray(source.balance_json) && source.balance_json.length === 1 &&
      source.balance_json[0].poolKey === marker.sourcePoolKey &&
      quantity(source.balance_json[0].opening_quantity) === q.originalOpeningQuantity);
    const productUnits = units.filter(row => row.client_product_id === product.recordID);
    fail(productUnits.length === 1);
    const unit = productUnits[0];
    fail(!retired(unit) && unit.recordID === marker.unitId && unit.network_id === product.network_id &&
      unit.unit_kind === 'procedure' && unit.source_pool_key === marker.sourcePoolKey &&
      quantity(unit.issued_quantity) === q.issuedAfterQuantity &&
      absent(unit, ['issued_minor','remaining_minor','allocated_revenue_minor']));
    const history = movements.filter(row => row.unit_id === unit.recordID);
    const external = byMove.get(marker.movementId);
    fail(external && !retired(external) && external.network_id === product.network_id &&
      external.unit_id === unit.recordID && external.kind === marker.movementKind &&
      quantity(external.quantity) === q.quantity && external.operation_id === marker.operationId &&
      external.occurred_at === marker.occurredAt &&
      absent(external, ['amount_minor','certificate_allocation_id','service_delivery_id','visit_item_id','refund_item_id','reverses_id']));
    fail(!movements.some(row => row.reverses_id === external.recordID));
    const originalIssues = history.filter(row => row.kind === 'issue' && row.recordID !== external.recordID);
    fail(originalIssues.length === 1);
    const original = originalIssues[0];
    fail(!retired(original) && original.network_id === product.network_id &&
      original.operation_id === product.operation_id && quantity(original.quantity) === q.originalOpeningQuantity &&
      original.occurred_at === source.captured_at && original.recordID !== marker.movementId &&
      absent(original, ['amount_minor','reverses_id','certificate_allocation_id','service_delivery_id','visit_item_id']));

    const baseline = marker.localMovementIds.map(value => byMove.get(value));
    fail(baseline.every(Boolean) && !marker.localMovementIds.includes(marker.movementId) &&
      !marker.localMovementIds.includes(original.recordID));
    fail(packageLocalHistoryDigest(baseline) === marker.localHistorySHA256 &&
      localNet(baseline, product.network_id, unit.recordID, byMove, external.recordID) === q.localNetQuantity);
    const local = history.filter(row => row.recordID !== external.recordID && row.recordID !== original.recordID);
    const ordinary = local.filter(row => row.kind === 'consume' || row.kind === 'restore');
    const net = localNet(ordinary, product.network_id, unit.recordID, byMove, external.recordID);
    let closed = 0n;
    for (const move of local.filter(row => row.kind !== 'consume' && row.kind !== 'restore')) {
      fail(['expire','cancel'].includes(move.kind) && !retired(move) && move.network_id === product.network_id &&
        id(move.operation_id) && utc(move.occurred_at) &&
        absent(move, ['amount_minor','reverses_id','certificate_allocation_id']));
      closed += quantity(move.quantity);
    }
    const remaining = q.originalOpeningQuantity + (marker.movementKind === 'issue' ? q.quantity : -q.quantity) - net - closed;
    fail(remaining >= 0n && remaining <= q.issuedAfterQuantity && quantity(unit.remaining_quantity) === remaining);

    const run = runs.find(row => row.recordID === marker.importRunId);
    fail(run && !retired(run) && run.network_id === product.network_id && run.source_system === 'yclients' &&
      run.mode === 'apply' && run.state === 'succeeded' && run.mapping_version === PROFILE &&
      typeof run.backup_reference === 'string' && run.backup_reference.trim().length > 0 &&
      ids(run.source_files) && run.source_files.length > 0 && object(run.source_checksums_json) &&
      run.source_files.every(value => typeof run.source_checksums_json[value] === 'string' && HASH.test(run.source_checksums_json[value])) &&
      Object.values(run.source_checksums_json).includes(marker.evidenceSHA256));
    const entries = run.counts_json?.packageBalanceRefresh?.entries;
    fail(Array.isArray(entries) && entries.length > 0 && entries.every(object));
    const entryMovements = new Set(), entryProducts = new Set(), entryUnits = new Set(), entryPools = new Set();
    for (const entry of entries) {
      exact(entry, KEYS);
      const poolKey = `${entry.sourceKey}/${entry.sourcePoolKey}`;
      fail(id(entry.movementId) && id(entry.productId) && id(entry.unitId) &&
        !entryMovements.has(entry.movementId) && !entryProducts.has(entry.productId) &&
        !entryUnits.has(entry.unitId) && !entryPools.has(poolKey));
      entryMovements.add(entry.movementId); entryProducts.add(entry.productId);
      entryUnits.add(entry.unitId); entryPools.add(poolKey);
    }
    const proofs = entries.filter(entry => entry.movementId === marker.movementId ||
      entry.productId === marker.productId || entry.unitId === marker.unitId ||
      entry.sourceKey === marker.sourceKey && entry.sourcePoolKey === marker.sourcePoolKey);
    fail(proofs.length === 1); exact(proofs[0], KEYS); fail(same(proofs[0], marker));
    result.set(external.recordID, {product,unit,marker,source,run});
  }
  return result;
}

export function collectExternalPackageBalanceMovements(data) {
  fail(object(data) && (data.package_dependencies == null || object(data.package_dependencies)));
  return collectPackageRefreshV2(data,collectExternalPackageBalanceMovementsV1,{records,localNet,historyDigest:packageLocalHistoryDigest});
}
