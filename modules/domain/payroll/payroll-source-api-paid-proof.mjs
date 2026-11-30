import {requireThat} from '../errors.mjs';
import {linePrice} from '../math.mjs';
import {sourceRublesToMinor} from '../imports/source-visit-plan.mjs';

export const API_PAID_SOURCE_FORMAT='epilaniya.yclients-api-paid-service-facts.v1';
const fail=(condition,message)=>requireThat(condition,'SOURCE_API_PAID_EVIDENCE_INVALID',message,422);
const id=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value)||Number.isSafeInteger(value)&&value>0;
const absent=value=>value===undefined||value===null||value===0||value==='0';
const same=(a,b)=>id(a)&&id(b)&&String(a)===String(b);
const amount=value=>{
  const minor=sourceRublesToMinor(value);
  fail(minor!==null,'Нет точной суммы в ответе YCLIENTS.');
  return minor;
};
function sourceInstant(value) {
  const instant=Date.parse(value);
  fail(typeof value==='string'&&/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)&&Number.isFinite(instant),
    'Нет точного времени операции YCLIENTS.');
  return instant;
}

export function validateSourceApiPaidServiceEvidence({source,timezone}) {
  fail(source?.format==='epilaniya.yclients-api-paid-service-evidence.v1','Нужен исходный пакет ответов API YCLIENTS.');
  const {record,active,deleted,checkedAsOf}=source;
  fail(record && [record.company_id,record.id,record.visit_id,record.staff_id].every(id) &&
    record.deleted===false && record.attendance===1 && record.visit_attendance===1 && record.paid_full===1 &&
    Array.isArray(record.services) && record.services.length>0 && record.services.length<=100 &&
    Array.isArray(record.documents) && !record.goods_transactions?.length,
  'Не подтверждены посещение, полная оплата или состав услуг.');
  const start=sourceInstant(record.datetime), end=sourceInstant(checkedAsOf);
  fail(end>=start && end<=Date.now() && sourceInstant(record.last_change_date)<=end,'Срез API не покрывает состояние записи.');
  const local=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  const workDate=local.format(start);
  const cash=record.documents.filter(doc=>String(doc.type_id)==='7');
  fail(cash.length===1 && record.documents.every(doc=>doc===cash[0] ||
    (String(doc.type_id)==='8' && doc.type_title==='Списание расходников' && same(doc.company_id,record.company_id) &&
      same(doc.record_id,record.id) && (absent(doc.visit_id)||same(doc.visit_id,record.visit_id)))),
  'Не подтверждён один кассовый документ записи.');
  const document=cash[0];
  fail(id(document.id)&&same(document.company_id,record.company_id)&&same(document.record_id,record.id)&&same(document.visit_id,record.visit_id),
    'Документ относится к другой записи.');
  for(const [query,flag] of [[active,0],[deleted,1]]){
    const params=query?.params;
    fail(query?.httpStatus===200 && !query.error && query.response?.success===true && Array.isArray(query.response?.data) &&
      query.path===`transactions/${record.company_id}` && same(params?.document_id,document.id) &&
      params.deleted===flag && params.page===1 && Number.isSafeInteger(params.count) && params.count>query.response.data.length &&
      /^\d{4}-\d\d-\d\d$/.test(params.start_date??'') && params.start_date<='2022-01-01' &&
      /^\d{4}-\d\d-\d\d$/.test(params.end_date??'') && params.end_date>=local.format(end),
    'Не подтверждено полное чтение активной и удалённой истории документа.');
  }
  fail(active.params.start_date===deleted.params.start_date && active.params.end_date===deleted.params.end_date &&
    deleted.response.data.length===0 && active.response.data.length===record.services.length,
  'Документ содержит отмену или неполный набор оплат.');
  const root={sourceTenant:String(record.company_id),sourceRecordId:String(record.id),sourceVisitId:String(record.visit_id),
    sourceEmployeeId:String(record.staff_id),workDate,documentId:String(document.id),checkedAsOf};
  const operations=new Set(),services=new Set();
  return {...root,services:record.services.map(service=>{
    fail(id(service.id)&&!services.has(String(service.id))&&/^(?:1)(?:\.0{1,4})?$/.test(String(service.amount)),
      'Услуга повторяется или содержит неподтверждённое количество.');
    services.add(String(service.id));
    const matched=active.response.data.filter(row=>same(row.sold_item_id,service.id)&&row.sold_item_type==='service');
    const payment=matched[0];
    const grossMinor=amount(service.cost_per_unit),discountBps=amount(service.discount),finalMinor=amount(service.cost_to_pay);
    const price=linePrice(grossMinor,'1',discountBps);
    fail(matched.length===1&&id(payment.id)&&!operations.has(String(payment.id))&&id(payment.account?.id)&&id(payment.expense?.id)&&
      same(payment.document_id,document.id)&&same(payment.record_id,record.id)&&same(payment.visit_id,record.visit_id)&&
      same(payment.client?.id,record.client?.id)&&
      BigInt(finalMinor)>0n&&price.final.toString()===finalMinor&&amount(payment.amount)===finalMinor&&
      local.format(sourceInstant(payment.date))===workDate&&sourceInstant(payment.date)<=end&&sourceInstant(payment.last_change_date)<=end,
    'Сумма, время или связь операции оплаты не подтверждены.');
    operations.add(String(payment.id));
    return {...root,sourceServiceId:String(service.id),quantity:'1',grossMinor,discountMinor:price.discount.toString(),
      discountBps,finalMinor,operationId:String(payment.id)};
  })};
}
