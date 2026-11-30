import {requireThat} from '../errors.mjs';
import {stable} from '../math.mjs';

const MARKER = 'externalCertificateConsumptionV1';
const PROFILE = 'yclients-certificate-external-consumption-v1';
const SOURCE_KEY = 'yclients:624783:certificate:14318832';
const REVIEWED = Object.freeze({
  networkId: '515236727552475137',
  productId: '8000000000000704946',
  unitId: '8000000000000704947',
  snapshotId: '8000000000000704944',
  clientId: '8000000000000124993',
  branchId: '8000000000000001338',
  openingDigest: '60699150603135976ba4abbd81f998e6388dae21e1ddf8c15f4c3804b4713c75',
});
const MARKER_KEYS = [
  'version', 'profile', 'sourceTenant', 'sourceInstanceId', 'sourceTransactionId',
  'sourceVisitId', 'sourceBranchId', 'branchId', 'amountMinor', 'occurredAt',
  'movementId', 'importRunId', 'operationId', 'evidenceSHA256',
  'baselineRemainingMinor', 'remainingAfterMinor', 'issuedMinor',
];
const ID = /^[1-9][0-9]{0,18}$/;
const HASH = /^[a-f0-9]{64}$/;
const MINOR = /^(?:0|[1-9][0-9]{0,14})$/;
const object = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
const fail = ok => requireThat(ok, 'CERTIFICATE_EXTERNAL_SOURCE_CONSUMPTION_INVALID',
  'Исходное списание сертификата требует сверки', 409);
const id = value => typeof value === 'string' && ID.test(value);
const minor = value => typeof value === 'string' && MINOR.test(value);
const retired = row => ['deleted_at', 'deletedAt', 'archived_at', 'archivedAt']
  .some(key => row[key] != null) || row.deleted === true || row.archived === true;
const absent = (row, keys) => keys.every(key => row[key] == null);

function exactKeys(value, keys) {
  fail(object(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key)) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => Object.hasOwn(descriptor, 'value')));
}

function signature(handle, row) {
  if (handle === 'client_products') {
    const config = row.configuration_snapshot_json;
    const relevant = object(config) && (Object.hasOwn(config, MARKER) ||
      config.certificateOpening?.sourceKey === SOURCE_KEY) || row.certificate_source_snapshot_id === REVIEWED.snapshotId;
    // Other certificates intentionally lose their opening/rules projection in
    // report dependencies. They are not this helper's recognition evidence.
    if (!relevant) return {recordID: row.recordID, networkId: row.network_id ?? null,
      clientId: row.client_id ?? null, kind: row.kind ?? null,
      snapshotId: row.certificate_source_snapshot_id ?? null, retired: retired(row)};
  }
  const fields = {
    client_products: ['recordID', 'network_id', 'client_id', 'kind', 'certificate_source_snapshot_id',
      'sale_item_id', 'source_snapshot_id', 'issued_at', 'operation_id', 'allowed_branch_ids'],
    client_product_units: ['recordID', 'network_id', 'client_product_id', 'unit_kind',
      'issued_minor', 'remaining_minor', 'service_id', 'issued_quantity', 'remaining_quantity', 'allocated_revenue_minor'],
    product_movements: ['recordID', 'network_id', 'unit_id', 'kind', 'amount_minor', 'operation_id',
      'occurred_at', 'quantity', 'reverses_id', 'certificate_allocation_id', 'visit_item_id',
      'service_delivery_id', 'refund_item_id'],
    certificate_allocations: ['recordID', 'product_movement_id'],
    import_runs: ['recordID', 'network_id', 'source_system', 'mapping_version', 'state'],
  }[handle];
  const result = Object.fromEntries(fields.map(key => [key, row[key] ?? null]));
  result.retired = retired(row);
  if (handle === 'client_products') {
    const config = row.configuration_snapshot_json;
    result.hasCode = row.code != null;
    result.configuration = object(config) ? {
      origin: config.origin ?? null,
      opening: object(config.certificateOpening) ? {
        sourceKey: config.certificateOpening.sourceKey ?? null,
        snapshotDigest: config.certificateOpening.snapshotDigest ?? null,
        financialBasis: config.certificateOpening.financialBasis ?? null,
      } : null,
      originalBuyerClientId: config.certificate?.originalBuyerClientId ?? null,
      basisState: config.certificate?.basis?.state ?? null,
      markerPresent: Object.hasOwn(config, MARKER),
      marker: config[MARKER] ?? null,
    } : null;
  }
  if (handle === 'import_runs') result.proof = row.counts_json?.certificateConsumption ?? null;
  return result;
}

// Report dependency projections intentionally omit private/unused fields.
// Require agreement on every safe field used by this validator, treating null
// and absent optional fields equally. Duplicate IDs inside one partition still
// fail, and mismatched copies cannot establish a trusted chain.
function rows(data, handle) {
  const merged = new Map();
  for (const source of [data, data.certificate_dependencies ?? {}]) {
    const input = source[handle] ?? [];
    fail(Array.isArray(input));
    const seen = new Set();
    for (const row of input) {
      fail(object(row) && id(row.recordID) && !seen.has(row.recordID));
      seen.add(row.recordID);
      if (merged.has(row.recordID)) fail(same(signature(handle, merged.get(row.recordID)), signature(handle, row)));
      else merged.set(row.recordID, row);
    }
  }
  return [...merged.values()];
}

/**
 * Recognize only the reviewed external source consumption as a product-ledger
 * fact. The returned IDs are excluded from ordinary local revenue recognition;
 * this function creates no entries, allocations, sales or service deliveries.
 * The caller must load complete product/unit/movement/import-run dependencies.
 * No raw certificate code, private opening proof or source payload is read.
 */
export function collectExternalCertificateConsumptionMovements(data) {
  fail(object(data) && (data.certificate_dependencies == null || object(data.certificate_dependencies)));
  const products = rows(data, 'client_products');
  const marked = products.filter(product => object(product.configuration_snapshot_json) &&
    Object.hasOwn(product.configuration_snapshot_json, MARKER));
  if (!marked.length) return new Set();
  fail(marked.length === 1);
  const product = marked[0], config = product.configuration_snapshot_json, marker = config[MARKER];
  exactKeys(marker, MARKER_KEYS);
  fail(marker.version === 1 && marker.profile === PROFILE &&
    marker.sourceTenant === '624783' && marker.sourceInstanceId === '14318832' &&
    marker.sourceTransactionId === '827405003' && marker.sourceVisitId === '2020476123' &&
    marker.sourceBranchId === '705004' && marker.branchId === REVIEWED.branchId &&
    marker.amountMinor === '69000' && marker.occurredAt === '2026-10-12T12:35:00.000Z' &&
    marker.baselineRemainingMinor === '200000' && marker.remainingAfterMinor === '131000' &&
    marker.issuedMinor === '200000' && id(marker.movementId) && id(marker.importRunId) &&
    id(marker.operationId) && typeof marker.evidenceSHA256 === 'string' && HASH.test(marker.evidenceSHA256));
  fail(new Set([marker.movementId, marker.importRunId, marker.operationId,
    REVIEWED.productId, REVIEWED.unitId, REVIEWED.snapshotId]).size === 6);
  fail(BigInt(marker.baselineRemainingMinor) - BigInt(marker.amountMinor) === BigInt(marker.remainingAfterMinor) &&
    BigInt(marker.baselineRemainingMinor) === BigInt(marker.issuedMinor));

  const opening = config.certificateOpening;
  fail(!retired(product) && product.recordID === REVIEWED.productId &&
    product.network_id === REVIEWED.networkId && product.kind === 'certificate' &&
    product.client_id === REVIEWED.clientId && product.certificate_source_snapshot_id === REVIEWED.snapshotId &&
    absent(product, ['sale_item_id', 'source_snapshot_id', 'code']) &&
    config.origin === 'yclients_certificate_opening_v1' && object(opening) &&
    opening.sourceKey === SOURCE_KEY && opening.snapshotDigest === REVIEWED.openingDigest &&
    opening.financialBasis === 'unresolved' && object(config.certificate) &&
    config.certificate.originalBuyerClientId === REVIEWED.clientId &&
    config.certificate.basis?.state === 'unverified' &&
    Array.isArray(product.allowed_branch_ids) && product.allowed_branch_ids.includes(REVIEWED.branchId));
  fail(products.filter(row => row.configuration_snapshot_json?.certificateOpening?.sourceKey === SOURCE_KEY ||
    row.certificate_source_snapshot_id === REVIEWED.snapshotId).length === 1);

  const units = rows(data, 'client_product_units');
  const productUnits = units.filter(row => row.client_product_id === product.recordID);
  fail(productUnits.length === 1);
  const unit = productUnits[0];
  fail(!retired(unit) && unit.recordID === REVIEWED.unitId && unit.network_id === REVIEWED.networkId &&
    unit.unit_kind === 'money' && unit.issued_minor === marker.issuedMinor && minor(unit.remaining_minor) &&
    BigInt(unit.remaining_minor) <= BigInt(marker.remainingAfterMinor) &&
    absent(unit, ['service_id', 'issued_quantity', 'remaining_quantity', 'allocated_revenue_minor']));

  const movements = rows(data, 'product_movements');
  const movement = movements.find(row => row.recordID === marker.movementId);
  fail(movement && !retired(movement) && movement.network_id === REVIEWED.networkId &&
    movement.unit_id === unit.recordID && movement.kind === 'consume' &&
    movement.amount_minor === marker.amountMinor && movement.operation_id === marker.operationId &&
    movement.occurred_at === marker.occurredAt &&
    absent(movement, ['quantity', 'reverses_id', 'certificate_allocation_id', 'visit_item_id',
      'service_delivery_id', 'refund_item_id']));
  // A local reversal must never turn this external event into spendable money.
  fail(!movements.some(row => row.reverses_id === movement.recordID));
  const issues = movements.filter(row => row.unit_id === unit.recordID && row.kind === 'issue');
  fail(issues.length === 1 && !retired(issues[0]) && issues[0].network_id === REVIEWED.networkId &&
    issues[0].amount_minor === marker.issuedMinor && issues[0].operation_id === product.operation_id &&
    id(product.operation_id) && product.operation_id !== marker.operationId &&
    issues[0].occurred_at === product.issued_at &&
    Number.isFinite(Date.parse(product.issued_at)) && Date.parse(product.issued_at) < Date.parse(marker.occurredAt) &&
    absent(issues[0], ['quantity', 'reverses_id', 'certificate_allocation_id']));
  fail(!rows(data, 'certificate_allocations').some(row => row.product_movement_id === movement.recordID));

  const run = rows(data, 'import_runs').find(row => row.recordID === marker.importRunId);
  fail(run && !retired(run) && run.network_id === REVIEWED.networkId &&
    run.source_system === 'yclients' && run.mapping_version === PROFILE && run.state === 'succeeded');
  const proof = run.counts_json?.certificateConsumption;
  exactKeys(proof, [...MARKER_KEYS, 'productId', 'unitId', 'clientId']);
  fail(MARKER_KEYS.every(key => proof[key] === marker[key]) &&
    proof.productId === product.recordID && proof.unitId === unit.recordID && proof.clientId === product.client_id);
  return new Set([movement.recordID]);
}
