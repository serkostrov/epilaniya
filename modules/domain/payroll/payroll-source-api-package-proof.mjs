import {requireThat} from '../errors.mjs';
import {linePrice} from '../math.mjs';
import {sourceRublesToMinor} from '../imports/source-visit-plan.mjs';

export const API_PACKAGE_SOURCE_FORMAT = 'epilaniya.yclients-api-prepaid-package-service-facts.v1';
export const API_PACKAGE_EVIDENCE_FORMAT = 'epilaniya.yclients-api-prepaid-package-service-evidence.v1';

const fail = (condition,message) => requireThat(condition,'SOURCE_API_PACKAGE_EVIDENCE_INVALID',message,422);
const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) || Number.isSafeInteger(value) && value > 0;
const same = (a,b) => id(a) && id(b) && String(a) === String(b);
const absent = value => value === undefined || value === null || value === 0 || value === '0';
const exact = (rows,message) => {fail(rows.length === 1,message); return rows[0];};
const money = value => {
  const negative = typeof value==='number' && value<0 || typeof value==='string' && value.startsWith('-');
  const absolute = negative ? typeof value==='number' ? -value : value.slice(1) : value;
  const result = sourceRublesToMinor(absolute);
  fail(result !== null,'Нет точной денежной суммы в ответе YCLIENTS.');
  return BigInt(result) * (negative ? -1n : 1n);
};
function instant(value) {
  const at = Date.parse(value);
  fail(typeof value === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) && Number.isFinite(at),'Нет точного времени в ответе YCLIENTS.');
  return at;
}
const sum = (rows,amount) => rows.reduce((total,row) => total+amount(row),0n);
function currentLoyalty(row) {
  return id(row.id) && row.status_id === 1 && absent(row.original_transaction_id);
}

function readAccount(account, clientId, end) {
  const {owner,history,topupDocuments} = account ?? {};
  const accountId = owner?.deposit?.id;
  const network = owner?.deposit?.salon_group_id;
  fail(id(accountId) && id(network) && same(owner.clientId,clientId) && money(owner.deposit.initial_balance) === 0n,
    'Не подтверждён владелец счёта или начальный остаток.');
  const raw = history?.response?.data;
  fail(history?.route === `deposits/chain/${network}/deposit_history/${accountId}` &&
    history.query && Object.keys(history.query).length === 0 && history.httpStatus === 200 && !history.error &&
    history.response.success === true && Array.isArray(raw) && raw.length > 0 && raw.length <= 10000 &&
    history.response.meta?.count === raw.length && instant(history.readAtUtc) <= end && Array.isArray(topupDocuments),
    'Нет полного ответа об истории личного счёта.');
  const rows = raw.map(({deposit_transaction:row,deposit_transaction_type:type}) => {
    fail(id(row?.id) && same(row.deposit_id,accountId) && same(row.deposit?.id,accountId) &&
      same(row.deposit.salon_group_id,network) && money(row.deposit.initial_balance) === 0n &&
      row.deleted === false && !row.date_delete && instant(row.date_create) <= instant(history.readAtUtc),
      'История содержит удалённую, постороннюю или более новую операцию.');
    return {row,type:type?.id,at:instant(row.date_create),value:money(row.amount)};
  }).sort((a,b) => a.at-b.at);
  fail(new Set(rows.map(item => String(item.row.id))).size === rows.length &&
    new Set(rows.filter(item=>item.value!==0n).map(item=>item.at)).size === rows.filter(item=>item.value!==0n).length,
    'Состав или порядок операций счёта неоднозначен.');
  const opening = exact(rows.filter(item=>item.type===3),'Нет единственного открытия личного счёта.');
  fail(rows[0] === opening && opening.at === instant(owner.deposit.date_create),'Начало истории личного счёта не подтверждено.');
  let balance=0n;
  for (const item of rows) {
    const {row,type,value,at}=item;
    fail(type===1 && value>0n || type===2 && value<0n || type===3 && value===0n,'Неизвестный вид операции личного счёта.');
    balance += value;
    fail(balance>=0n,'История личного счёта содержит отрицательный остаток.');
    if (type !== 1) continue;
    const proof = exact(topupDocuments.filter(doc=>same(doc.branch,row.salon_id) && same(doc.documentId,row.document_id)),
      'Пополнение личного счёта не связано с одним кассовым документом.');
    const active = proof.active;
    fail(Array.isArray(active) && active.length===1 && Array.isArray(proof.deleted) && proof.deleted.length===0,
      'История кассового документа пополнения неполна или содержит отмену.');
    const [payment]=active;
    fail(id(payment.id) && same(payment.document_id,row.document_id) && same(payment.client?.id,clientId) &&
      id(payment.account?.id) && payment.expense?.type===7 && payment.expense.title==='Пополнение счета' &&
      money(payment.amount)===value && instant(payment.date)<=at && instant(payment.last_change_date)<=end,
      'Не подтверждено проведённое пополнение личного счёта.');
  }
  fail(rows.every(item=>money(item.row.deposit.balance)===balance),'История не сходится с остатком личного счёта.');
  return rows;
}

function validateAccountServiceAllocations({documentRecord, stock, record, clientId, end, loyalty, active, network}) {
  const allocations=loyalty.filter(row=>row.type_id===11 && row.item_type_id===1);
  if (!allocations.length) return;
  const purchase=documentRecord;
  fail(id(purchase?.id) && id(purchase.visit_id) && purchase.deleted===false &&
    same(purchase.company_id,record.company_id) && same(purchase.client?.id,clientId) &&
    instant(purchase.datetime)===instant(stock.create_date) && instant(purchase.last_change_date)<=end &&
    Array.isArray(purchase.documents) && Array.isArray(purchase.services) && Array.isArray(purchase.goods_transactions),
    'Не подтверждена запись покупки с распределением оплаты на услугу.');
  const doc=exact(purchase.documents.filter(row=>row.type_id===7),'Нет единственного кассового документа покупки.');
  fail(same(doc.id,stock.document_id) && same(doc.record_id,purchase.id) && same(doc.visit_id,purchase.visit_id) &&
    same(doc.company_id,purchase.company_id),'Кассовый документ относится к другой покупке.');
  const sold=exact(purchase.goods_transactions.filter(row=>same(row.id,stock.id)),'Нет единственной строки купленного абонемента.');
  fail(same(sold.good_id,stock.good?.id) && same(sold.loyalty_abonement_id,stock.loyalty_abonement_id) &&
    String(sold.amount)==='-1','Товарная строка относится к другому абонементу.');
  const byService=new Map();
  for (const row of allocations) {
    fail(currentLoyalty(row) && absent(row.goods_transaction_id) && same(row.item_record_id,purchase.id) &&
      same(row.visit_id,purchase.visit_id) && same(row.salon_group_id,network) && id(row.item_id) && id(row.services_transaction_id) &&
      money(row.amount)>0n && !loyalty.some(reversal=>same(reversal.original_transaction_id,row.id)),
      'Списание со счёта не связано с услугой покупки или было отменено.');
    const group=byService.get(String(row.item_id))??[];
    group.push(row);
    byService.set(String(row.item_id),group);
  }
  for (const [serviceId, rows] of byService) {
    const service=exact(purchase.services.filter(row=>same(row.id,serviceId)),'Нет единственной оплаченной услуги покупки.');
    const expected=linePrice(money(service.cost_per_unit).toString(),'1',money(service.discount).toString()).final;
    fail(String(service.amount)==='1' && expected>0n && money(service.cost_to_pay)===0n &&
      rows.every(row=>same(row.services_transaction_id,rows[0].services_transaction_id)) &&
      !active.some(row=>row.sold_item_type==='service' && same(row.sold_item_id,serviceId)) && sum(rows,row=>money(row.amount))===expected,
      'Списание со счёта не совпадает со стоимостью услуги покупки.');
  }
  fail(new Set([...byService.values()].map(rows=>String(rows[0].services_transaction_id))).size===byService.size,
    'Одна операция услуги отнесена к нескольким строкам покупки.');
}

function salePayment(sale, {packageId, clientId, record, serviceAt, end}) {
  const {stock,documentStock,loyalty,active,deleted,account} = sale ?? {};
  fail(stock && id(stock.id) && id(stock.document_id) && same(sale.branch,record.company_id) &&
    same(stock.loyalty_abonement_id,packageId) && same(stock.client?.id,clientId) &&
    stock.type_id===1 && String(stock.amount)==='-1' && instant(stock.create_date)<serviceAt && instant(stock.last_change_date)<=end &&
    Array.isArray(documentStock) && Array.isArray(loyalty) && Array.isArray(active) && Array.isArray(deleted),
    'Не подтверждена продажа точного экземпляра абонемента.');
  const goods = new Map();
  for (const item of documentStock) {
    fail(id(item.id) && same(item.document_id,stock.document_id) && item.type_id===1 && money(item.amount)<0n && !goods.has(String(item.id)),
      'Состав складского документа неоднозначен или содержит возврат.');
    goods.set(String(item.id),item);
  }
  fail(goods.has(String(stock.id)) && same(goods.get(String(stock.id)).loyalty_abonement_id,packageId),
    'Строка продажи отсутствует в складском документе.');
  const price = linePrice(money(stock.cost_per_unit).toString(),'1',money(stock.discount).toString()).final;
  fail(price>0n && deleted.length===0 && active.every(row=>same(row.document_id,stock.document_id)),
    'Не подтверждена цена покупки или есть отменённая оплата.');
  const relevant = loyalty.filter(row=>same(row.goods_transaction_id,stock.id));
  const deposits = relevant.filter(row=>row.type_id===11);
  fail(new Set(loyalty.map(row=>String(row.id))).size===loyalty.length &&
    relevant.every(row=>row.type_id===11 || money(row.amount)===0n),
    'Продажа абонемента использует неподтверждённую скидку, оплату или возврат.');
  let coveredByAccount=0n;
  if (deposits.length || account) {
    const ledger = readAccount(account,clientId,end);
    validateAccountServiceAllocations({documentRecord:sale.documentRecord,stock,record,clientId,end,loyalty,active,
      network:account.owner.deposit.salon_group_id});
    const byTime = new Map();
    for (const row of loyalty.filter(row=>row.type_id===11)) {
      const at=instant(row.created_date), item=goods.get(String(row.goods_transaction_id));
      if (row.item_type_id!==1) fail(currentLoyalty(row) && item && row.item_type_id===7 && same(row.item_id,item.good?.id) && money(row.amount)>0n,
          'Списание личного счёта неоднозначно сопоставлено со строкой продажи.');
      const list=byTime.get(at) ?? [];
      list.push(row);
      byTime.set(at,list);
    }
    const usedDebits = new Set();
    for (const [at,rows] of byTime) {
      const allocated = sum(rows,row=>money(row.amount));
      const match = exact(ledger.filter(item=>item.type===2 && item.at===at && same(item.row.document_id,stock.document_id) &&
        same(item.row.salon_id,sale.branch)), 'Нужно одно точное списание по кассовому документу.');
      fail(-match.value===allocated,'Списание не сходится с распределением по строкам продажи.');
      usedDebits.add(String(match.row.id));
      const own=rows.filter(row=>same(row.goods_transaction_id,stock.id));
      fail(!own.length || at<serviceAt,'Абонемент оплачен после оказания услуги.');
      coveredByAccount += sum(own,row=>money(row.amount));
    }
    fail(ledger.filter(item=>item.type===2 && same(item.row.document_id,stock.document_id) && same(item.row.salon_id,sale.branch))
      .every(item=>usedDebits.has(String(item.row.id))),'Не распределены все списания по документу продажи.');
  }
  const cash = active.filter(row=>row.sold_item_type==='goods_transaction' && same(row.sold_item_id,stock.id));
  fail(new Set(cash.map(row=>String(row.id))).size===cash.length && cash.every(row=>id(row.id) && same(row.client?.id,clientId) &&
    id(row.account?.id) && row.expense?.type===7 && money(row.amount)>0n && instant(row.date)<serviceAt && instant(row.last_change_date)<=end),
    'Кассовая часть оплаты абонемента не подтверждена.');
  const coveredByCash = sum(cash,row=>money(row.amount));
  fail(coveredByAccount+coveredByCash===price,'Подтверждённые оплаты не покрывают цену покупки абонемента.');
  return {saleDocumentId:String(stock.document_id),goodsTransactionId:String(stock.id),
    purchasePriceMinor:String(price), purchaseAccountMinor:String(coveredByAccount), purchaseCashMinor:String(coveredByCash)};
}

export function validateSourceApiPackageEvidence({source,timezone}) {
  fail(source?.format===API_PACKAGE_EVIDENCE_FORMAT,'Нужен исходный пакет подтверждения абонемента.');
  const {record,checkedAsOf,loyalty,lines}=source;
  const end=instant(checkedAsOf);
  fail(record && [record.company_id,record.id,record.visit_id,record.staff_id,record.client?.id].every(id) &&
    record.deleted===false && record.attendance===1 && record.visit_attendance===1 &&
    Array.isArray(record.services) && Array.isArray(record.finance_transactions) && Array.isArray(loyalty) &&
    Array.isArray(lines) && lines.length>0 && lines.length<=100,'Не подтверждено оказание услуги и состав визита.');
  if (record.paid_full!==1) {
    const selected=new Set(lines.map(line=>String(line.serviceId)));
    const unpaid=record.services.some(service=>id(service.id) && !selected.has(String(service.id)) &&
      money(service.cost_to_pay)>0n && !record.finance_transactions.some(payment=>
        payment.sold_item_type==='service' && same(payment.sold_item_id,service.id)));
    fail(record.paid_full===0 && unpaid,'Нет отдельной неоплаченной услуги в частично оплаченном визите.');
  }
  const serviceAt=instant(record.datetime);
  fail(serviceAt<=end && end<=Date.now() && instant(record.last_change_date)<=end,'Срез API не покрывает состояние визита.');
  const local=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  const workDate=local.format(serviceAt);
  const root={sourceTenant:String(record.company_id),sourceRecordId:String(record.id),sourceVisitId:String(record.visit_id),
    sourceEmployeeId:String(record.staff_id),workDate,checkedAsOf};
  const seenServices=new Set(), seenUses=new Set();
  const services=lines.map(({serviceId,sale})=>{
    fail(id(serviceId) && !seenServices.has(String(serviceId)),'Исходная услуга повторяется.');
    seenServices.add(String(serviceId));
    const service=exact(record.services.filter(row=>same(row.id,serviceId)),'Нет единственной позиции оказанной услуги.');
    fail(String(service.amount)==='1' && money(service.discount)===0n && money(service.cost_to_pay)===0n &&
      !record.finance_transactions.some(row=>row.sold_item_type==='service' && same(row.sold_item_id,serviceId)),
      'Нужна одна услуга без новой оплаты и без скидки.');
    const related=loyalty.filter(row=>same(row.item_id,serviceId) && same(row.item_record_id,record.id));
    const use=exact(related.filter(row=>row.type_id===9),'Нужно одно точное использование абонемента.');
    const revaluation=exact(related.filter(row=>row.type_id===10),'Нужен один точный перерасчёт стоимости.');
    const useAt=instant(use.created_date);
    fail([use,revaluation].every(row=>currentLoyalty(row) && row.item_type_id===1 && same(row.visit_id,record.visit_id) &&
      same(row.abonement_id,use.abonement_id) && same(row.services_transaction_id,use.services_transaction_id)) &&
      !same(use.id,revaluation.id) && !seenUses.has(String(use.id)) && useAt===instant(revaluation.created_date) &&
      useAt<=end && local.format(useAt)===workDate &&
      !loyalty.some(row=>same(row.original_transaction_id,use.id) || same(row.original_transaction_id,revaluation.id)),
      'Списание и перерасчёт не связаны с этой услугой или были отменены.');
    seenUses.add(String(use.id));
    const packageMinor=money(use.amount), packageRevaluationMinor=money(revaluation.amount), retailGrossMinor=money(service.cost_per_unit);
    fail(packageMinor>0n && packageRevaluationMinor>=0n && packageMinor+packageRevaluationMinor===retailGrossMinor,
      'Списание и перерасчёт не сходятся с ценой услуги.');
    const funding=salePayment(sale,{packageId:use.abonement_id,clientId:record.client.id,record,serviceAt,end});
    return {...root,...funding,kind:'package',sourceServiceId:String(serviceId),useId:String(use.id),recalculationId:String(revaluation.id),
      retailGrossMinor:String(retailGrossMinor),packageRevaluationMinor:String(packageRevaluationMinor),packageMinor:String(packageMinor),
      quantity:'1',grossMinor:String(packageMinor),finalMinor:String(packageMinor),discountMinor:'0'};
  });
  return {...root,kind:'multi',services};
}
