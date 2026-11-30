import {requireThat} from '../errors.mjs';
import {sourceRublesToMinor,sourceLocalToInstant} from '../imports/source-visit-plan.mjs';
import {canonicalWebhookTime} from '../imports/yclients-webhook-visits.mjs';
import {linePrice} from '../math.mjs';

const fail = (ok, message) => requireThat(ok, 'SOURCE_PAID_SERVICE_EVIDENCE_INVALID', message, 422);
const obj = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const id = value => (typeof value === 'string' && /^[1-9]\d*$/.test(value)) || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
const ident = value => { fail(id(value), 'Требуется точный положительный идентификатор.'); return String(value); };
const instant = value => { try { const fraction=typeof value==='string' ? value.match(/\.(\d{1,3})(?=Z|[+-])/u)?.[1] : null; const normalized=fraction ? value.replace(/\.\d{1,3}(?=Z|[+-])/u,'') : value; return Date.parse(canonicalWebhookTime(normalized)) + Number((fraction??'').padEnd(3,'0') || 0); } catch { fail(false, 'Требуется точное время с часовым поясом.'); } };
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value.slice(0,4) !== '0000' && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value;
const minor = value => { fail(typeof value==='string' && /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value) || typeof value==='number' && Number.isSafeInteger(value), 'Недопустимая сумма операции.'); let result; try { result=sourceRublesToMinor(value); } catch { fail(false,'Недопустимая сумма операции.'); } fail(result!==null && BigInt(result)>0n,'Сумма операции должна быть положительной.'); return result; };
const documentNumber = value => { fail(text(value) || typeof value==='number' && Number.isSafeInteger(value) && value>0,'Нужен точный номер документа.'); return String(value); };
const localDay = (value, timezone) => {
  const time = instant(value); let parts;
  try { parts = new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(time)); }
  catch { fail(false, 'Требуется действительный часовой пояс.'); }
  const get = type => parts.find(part=>part.type===type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
};

/** Structural validation only. The checked history is an attestation by the
 * packet preparer, not independent verification of a provider UI or API. */
export function validateSourcePaidServiceEvidence(evidence) {
  fail(obj(evidence) && text(evidence.timezone) && obj(evidence.record) && obj(evidence.operation) && obj(evidence.history), 'Требуется полный пакет подтверждения.');
  const {timezone,record:recordWebhook,operation:financeWebhook,history} = evidence;
  fail(recordWebhook.resource === 'record' && financeWebhook.resource === 'finances_operation' && obj(recordWebhook.data) && obj(financeWebhook.data), 'Неверные типы исходных событий.');
  const record = recordWebhook.data, finance = financeWebhook.data;
  const company = ident(record.company_id), recordId = ident(record.id), visit = ident(record.visit_id), employee = ident(record.staff_id);
  fail(record.attendance === 1 && record.visit_attendance === 1 && record.paid_full === 1 && record.deleted === false, 'Посещение и полная оплата не подтверждены.');
  fail(Array.isArray(record.services) && record.services.length === 1 && obj(record.services[0]) && Array.isArray(record.documents) && record.documents.length === 1 && obj(record.documents[0]), 'Требуются ровно одна услуга и один документ.');
  const service = record.services[0], document = record.documents[0];
  const serviceId = ident(service.id), documentId = ident(document.id), operation = ident(finance.id);
  fail(/^(?:1)(?:\.0{1,4})?$/.test(String(service.amount)) && (text(document.number) || typeof document.number==='number' && Number.isSafeInteger(document.number) && document.number>0) && id(document.type_id), 'Нужно одно оказание и точный документ.');
  let gross,final,discountBps;
  try { gross=sourceRublesToMinor(service.cost_per_unit);final=sourceRublesToMinor(service.cost_to_pay);discountBps=sourceRublesToMinor(service.discount); }
  catch { fail(false,'Цена или скидка услуги не подтверждены.'); }
  fail(gross !== null && final !== null && discountBps !== null && BigInt(gross)>0n && BigInt(final)>0n && BigInt(discountBps)<=10000n, 'Цена, скидка или итог услуги не подтверждены.');
  const priced=linePrice(gross,'1',discountBps);
  fail(priced.final.toString()===final,'Цена и скидка не совпадают с итогом услуги.');
  const amountMinor = final;
  fail(ident(document.company_id) === company && ident(document.record_id) === recordId && ident(document.visit_id) === visit, 'Документ относится к другой записи.');
  fail(ident(finance.record_id) === recordId && ident(finance.visit_id) === visit && ident(finance.document_id) === documentId && ident(finance.sold_item_id) === serviceId && finance.sold_item_type === 'service' && minor(finance.amount) === amountMinor, 'Финансовая операция не соответствует услуге.');
  fail(obj(finance.account) && id(finance.account.id) && obj(finance.expense) && text(finance.expense.title) && obj(finance.record), 'Не подтверждены касса, статья или запись операции.');
  const linked = finance.record;
  fail(ident(linked.id) === recordId && ident(linked.location_id) === company && ident(linked.staff_id) === employee && ident(linked.visit_id) === visit && linked.deleted === false, 'Вложенная запись операции не совпадает.');
  const workDate = localDay(record.datetime,timezone);
  let linkedAt; try { linkedAt=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(linked.date??'') ? sourceLocalToInstant(linked.date,timezone) : new Date(instant(linked.date)).toISOString(); } catch { fail(false,'Некорректная дата вложенной записи.'); }
  fail(localDay(linkedAt,timezone) === workDate && localDay(finance.date,timezone) === workDate, 'Локальные даты записи и операции не совпадают.');
  const asOf = instant(history.checkedAsOf);
  fail(asOf >= instant(record.datetime) && asOf >= instant(finance.date) && asOf <= Date.now(), 'Срез истории не охватывает операцию.');
  fail(history.document_number === documentNumber(document.number) && Array.isArray(history.queries) && history.queries.length === 2, 'Нужна аттестация истории одного документа.');
  const queryByDeleted = new Map();
  for (const query of history.queries) {
    fail(obj(query) && (query.deleted === 0 || query.deleted === 1) && !queryByDeleted.has(query.deleted) && query.document_number === documentNumber(document.number) && date(query.start_date) && date(query.end_date) && query.start_date <= workDate && query.end_date >= localDay(history.checkedAsOf,timezone) && query.start_date <= query.end_date && Number.isSafeInteger(query.total) && query.total >= 0 && Array.isArray(query.rows) && query.rows.length === query.total, 'Параметры или полнота аттестованной истории не подтверждены.');
    queryByDeleted.set(query.deleted,query);
  }
  fail(queryByDeleted.size === 2 && queryByDeleted.get(0).total === 1 && queryByDeleted.get(1).total === 0, 'Нужна одна активная операция без отменённых строк.');
  const observed = queryByDeleted.get(0).rows[0];
  fail(obj(observed) && ident(observed.record_id) === recordId && ident(observed.visit_id) === visit && ident(observed.operation_id) === operation && ident(observed.document_id) === documentId && typeof observed.row_hash === 'string' && /^[a-f0-9]{64}$/.test(observed.row_hash), 'Строка истории не соответствует операции.');
  return {sourceTenant:company,sourceRecordId:recordId,sourceVisitId:visit,sourceServiceId:serviceId,sourceEmployeeId:employee,
    workDate,quantity:'1',grossMinor:gross,discountMinor:priced.discount.toString(),discountBps,finalMinor:amountMinor,operationId:operation,documentId,checkedAsOf:history.checkedAsOf};
}
