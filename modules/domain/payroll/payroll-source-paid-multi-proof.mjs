import {requireThat} from '../errors.mjs';
import {validateSourcePaidServiceEvidence} from './payroll-source-paid-proof.mjs';

const fail = (ok, message) => requireThat(ok, 'SOURCE_PAID_SERVICE_EVIDENCE_INVALID', message, 422);
const obj = value => value && typeof value === 'object' && !Array.isArray(value);
const identifier = value => {
  fail((typeof value === 'string' && /^[1-9]\d*$/.test(value)) ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0), 'Требуется точный положительный идентификатор.');
  return String(value);
};

/** Validates the complete attested document before projecting each service to
 * the existing single-service proof. Multi-document history additionally attests
 * history.totalMinor and each active row's amountMinor as integer kopeck strings.
 * The history remains an attestation, not independent source verification. */
export function validateSourcePaidMultiServiceEvidence(evidence) {
  fail(obj(evidence) && obj(evidence.record) && obj(evidence.record.data) && obj(evidence.history), 'Требуется полный пакет подтверждения.');
  const {record, operations, history, timezone} = evidence;
  const services = record.data.services;
  fail(Array.isArray(services) && services.length >= 2 && services.length <= 100 &&
    Array.isArray(operations) && operations.length === services.length, 'Требуются от двух до ста услуг и операция на каждую услугу.');
  const documents = record.data.documents;
  fail(Array.isArray(documents) && documents.length >= 1 && documents.length <= 2 && documents.every(obj), 'Требуется один кассовый документ.');
  const cash = documents.filter(document => identifier(document.type_id) === '7');
  const stock = documents.filter(document => identifier(document.type_id) === '8');
  fail(cash.length === 1 && stock.length === documents.length - 1, 'Неверный набор документов.');
  if (stock.length) {
    const doc = stock[0], visit = doc.visit_id;
    fail(identifier(doc.id) !== identifier(cash[0].id) && doc.type_title === 'Списание расходников' &&
      identifier(doc.company_id) === identifier(record.data.company_id) && identifier(doc.record_id) === identifier(record.data.id) &&
      (visit === undefined || visit === null || visit === 0 || visit === '0' || identifier(visit) === identifier(record.data.visit_id)),
    'Складской документ не соответствует записи.');
  }

  const serviceIds = new Set();
  for (const service of services) {
    fail(obj(service), 'Некорректная услуга.');
    const key = identifier(service.id);
    fail(!serviceIds.has(key), 'Услуга повторяется.');
    serviceIds.add(key);
  }
  const operationByService = new Map(), operationIds = new Set();
  for (const operation of operations) {
    fail(obj(operation) && obj(operation.data), 'Некорректная операция.');
    fail((operation.status === undefined || ['create','update'].includes(operation.status)) && (operation.data.deleted === undefined || operation.data.deleted === false || operation.data.deleted === 0), 'Отменённая операция не подтверждает оплату.');
    const serviceId = identifier(operation.data.sold_item_id), operationId = identifier(operation.data.id);
    fail(serviceIds.has(serviceId) && !operationByService.has(serviceId) && !operationIds.has(operationId), 'Операции не соответствуют набору услуг.');
    operationByService.set(serviceId, operation);
    operationIds.add(operationId);
  }
  fail(operationByService.size === serviceIds.size, 'Не хватает операции услуги.');

  fail(history.documentHistoryComplete === true && Array.isArray(history.queries) && history.queries.length === 2, 'Требуется подтверждение полной истории документа.');
  const queries = new Map();
  for (const query of history.queries) {
    fail(obj(query) && (query.deleted === 0 || query.deleted === 1) && !queries.has(query.deleted) &&
      Number.isSafeInteger(query.total) && query.total >= 0 && Array.isArray(query.rows) && query.rows.length === query.total,
    'История документа неполна.');
    queries.set(query.deleted, query);
  }
  fail(queries.has(0) && queries.has(1) && queries.get(0).total === services.length && queries.get(1).total === 0,
    'Требуется по одной активной строке на операцию без отмен.');
  fail(typeof queries.get(0).start_date === 'string' && queries.get(0).start_date.slice(0,4) <= '2022' && queries.get(0).start_date === queries.get(1).start_date && queries.get(0).end_date === queries.get(1).end_date, 'Нужна одинаковая полная область истории с 2022 года или ранее.');
  const kopecks = value => {
    fail(typeof value === 'string' && /^[1-9]\d*$/.test(value), 'Требуется положительная сумма в копейках.');
    return BigInt(value);
  };
  const attestedTotal = kopecks(history.totalMinor);
  let historyTotal = 0n;
  const rowByOperation = new Map();
  for (const row of queries.get(0).rows) {
    fail(obj(row), 'Некорректная строка истории.');
    const operationId = identifier(row.operation_id);
    fail(operationIds.has(operationId) && !rowByOperation.has(operationId), 'Строки истории не соответствуют операциям.');
    historyTotal += kopecks(row.amountMinor);
    rowByOperation.set(operationId, row);
  }
  fail(rowByOperation.size === operationIds.size, 'Не хватает строки истории.');

  const proofs = services.map(service => {
    const operation = operationByService.get(identifier(service.id));
    const row = rowByOperation.get(identifier(operation.data.id));
    // New wrappers and arrays ensure that the caller's packet is never changed.
    const single = {timezone, record:{...record, data:{...record.data, services:[service], documents:[cash[0]]}}, operation,
      history:{...history, queries:history.queries.map(query => query.deleted === 0 ? {...query, total:1, rows:[row]} : {...query, rows:[...query.rows]})}};
    return validateSourcePaidServiceEvidence(single);
  });
  let servicesTotal = 0n;
  for (const proof of proofs) {
    const amount = BigInt(proof.finalMinor);
    fail(kopecks(rowByOperation.get(proof.operationId).amountMinor) === amount, 'Сумма строки истории не совпадает с операцией.');
    servicesTotal += amount;
  }
  fail(historyTotal === attestedTotal && servicesTotal === attestedTotal, 'Итог истории не совпадает с суммой услуг и операций.');
  const first = proofs[0];
  fail(proofs.every(proof => ['sourceTenant','sourceRecordId','sourceVisitId','sourceEmployeeId','workDate','documentId','checkedAsOf']
    .every(key => proof[key] === first[key])), 'Услуги относятся к разным документам или датам.');
  return {sourceTenant:first.sourceTenant, sourceRecordId:first.sourceRecordId, sourceVisitId:first.sourceVisitId,
    sourceEmployeeId:first.sourceEmployeeId, workDate:first.workDate, documentId:first.documentId,
    checkedAsOf:first.checkedAsOf, services:proofs};
}
