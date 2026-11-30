import {requireThat} from '../errors.mjs';
import {integer, quantity} from '../math.mjs';
import {affectsClientBalance} from '../finance/client-balance.mjs';

const check = (value, message) => requireThat(value, 'PAYROLL_VISIT_PAYMENT_UNCONFIRMED', message, 409);
const bonusCheck = (value, message) => requireThat(value, 'PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED', message, 409);

export async function loadPayrollBonusAllocations(tx, receivableIds) {
  if (!receivableIds.length) return [];
  const {rows} = await tx.query(`SELECT a.id::text AS "recordID", a.network_id::text, a.client_id::text,
      a.branch_id::text, a.visit_id::text, a.sale_id::text, a.sale_item_id::text, a.receivable_id::text,
      a.card_id::text, a.entry_id::text, a.amount_minor::text, a.effective_at::text, a.operation_id::text,
      a.reverses_id::text, a.refund_item_id::text, card.client_id::text AS card_client_id,
      e.kind AS entry_kind, e.source_type AS entry_source_type, e.amount_minor::text AS entry_amount_minor,
      totals.amount_minor AS entry_total_minor,
      (e.network_id=a.network_id AND e.card_id=a.card_id AND e.branch_id=a.branch_id AND
        e.operation_id=a.operation_id AND e.effective_at=a.effective_at AND e.source_system='crm' AND totals.matches) AS entry_matches
    FROM public.epilaniya_bonus_allocations a
    LEFT JOIN public.epilaniya_client_bonus_cards card ON card.network_id=a.network_id AND card.id=a.card_id
    LEFT JOIN public.epilaniya_client_bonus_entries e ON e.id=a.entry_id
    LEFT JOIN LATERAL (SELECT sum(leg.amount_minor)::text AS amount_minor,
        bool_and(leg.network_id=a.network_id AND leg.card_id=a.card_id AND leg.branch_id=a.branch_id AND
          leg.client_id=a.client_id AND leg.visit_id=a.visit_id AND leg.sale_id=a.sale_id AND
          leg.operation_id=a.operation_id AND leg.effective_at=a.effective_at AND
          (leg.reverses_id IS NULL)=(a.reverses_id IS NULL) AND leg.refund_item_id IS NOT DISTINCT FROM a.refund_item_id) AS matches
      FROM public.epilaniya_bonus_allocations leg WHERE leg.entry_id=a.entry_id) totals ON true
    WHERE a.network_id=$1 AND a.receivable_id=ANY($2::bigint[]) ORDER BY a.id`, [tx.networkId, receivableIds]);
  return rows;
}

function bonusCoverage(data, due, {network, branch, client, delivery, sold, sale, asOf}) {
  const rows = (data.bonus_allocations ?? []).filter(row => row.receivable_id === due.recordID);
  const declared = integer(due.bonus_covered_minor ?? '0');
  if (!rows.length && !declared) return {original:0n, restored:0n, reversals:[], sources:[]};
  const byId = new Map(rows.map(row => [row.recordID,row]));
  const restoredByAllocation = new Map();
  const sources = [], reversals = [];
  let original = 0n, restored = 0n;
  bonusCheck(byId.size === rows.length, 'Повторены записи списания бонусов.');
  for (const row of rows) {
    const amount = integer(row.amount_minor), totalEntry = integer(row.entry_total_minor), effectiveAt = Date.parse(row.effective_at);
    bonusCheck(row.network_id === network && row.branch_id === branch && row.client_id === client &&
      row.card_client_id === client && row.visit_id === delivery.visit_id && row.sale_item_id === sold.recordID &&
      row.sale_id === sale.recordID && row.entry_matches === true && amount > 0n && totalEntry >= amount && Number.isFinite(effectiveAt) && effectiveAt <= asOf,
    'Не подтверждены связь и дата зачёта бонусов.');
    if (!row.reverses_id) {
      bonusCheck(!row.refund_item_id && row.entry_kind === 'debit' && row.entry_source_type === 'redemption' &&
        integer(row.entry_amount_minor) === -totalEntry, 'Списание бонусов не совпадает с зачётом.');
      original += amount;
    } else {
      const prior = byId.get(row.reverses_id), refundItem = (data.refund_items ?? []).find(item => item.recordID === row.refund_item_id);
      const refund = refundItem && (data.refunds ?? []).find(value => value.recordID === refundItem.refund_id);
      bonusCheck(prior && !prior.reverses_id && prior.card_id === row.card_id && Date.parse(prior.effective_at) <= effectiveAt &&
        refundItem?.network_id === network && refundItem.sale_item_id === sold.recordID && refund?.network_id === network &&
        refund.state === 'posted' && refund.branch_id === branch && refund.client_id === client && refund.sale_id === sale.recordID &&
        refund.operation_id === row.operation_id && row.entry_kind === 'reversal' && row.entry_source_type === `refund_restore:${row.refund_item_id}` &&
        integer(row.entry_amount_minor) === totalEntry, 'Восстановление бонусов не совпадает с проведённым возвратом.');
      const allocationRestored = (restoredByAllocation.get(prior.recordID) ?? 0n) + amount;
      bonusCheck(allocationRestored <= integer(prior.amount_minor), 'Восстановлено больше бонусов, чем списано.');
      restoredByAllocation.set(prior.recordID, allocationRestored);
      restored += amount;
      reversals.push({itemId:row.refund_item_id,operationId:row.operation_id,amount});
    }
    sources.push({entity:'epilaniya_bonus_allocations',id:row.recordID},{entity:'epilaniya_client_bonus_entries',id:row.entry_id});
  }
  bonusCheck(original-restored === declared, 'Списание бонусов не совпадает с покрытием обязательства.');
  return {original, restored, reversals, sources};
}
const records = (data,handle) => {
  const result=new Map();
  for(const row of [...(data[handle]??[]),...(data.certificate_dependencies?.[handle]??[])]) {
    const old=result.get(row.recordID);
    check(!old || JSON.stringify(old)===JSON.stringify(row), 'Обнаружены противоречивые финансовые записи.');
    result.set(row.recordID,row);
  }
  return [...result.values()];
};

// Certificate restores/refunds require separate reconciliation. The complete
// unit movement history must establish capacity, rather than trusting a flag.
function certificateCoverage(data,due,{network,branch,client,delivery,asOf}) {
  const allocations=records(data,'certificate_allocations'),moves=records(data,'product_movements');
  const units=records(data,'client_product_units'),products=records(data,'client_products');
  const related=allocations.filter(row=>row.receivable_id===due.recordID);let total=0n;
  for(const allocation of related) {
    check(allocation.network_id===network && allocation.client_id===client && allocation.branch_id===branch && !allocation.reverses_id && allocation.operation_id && integer(allocation.amount_minor)>0n,'Зачёт сертификата не подтверждён.');
    const unit=units.find(row=>row.recordID===allocation.unit_id),product=unit&&products.find(row=>row.recordID===unit.client_product_id),movement=moves.find(row=>row.recordID===allocation.product_movement_id);
    check(unit?.network_id===network && unit.unit_kind==='money' && product?.network_id===network && product.kind==='certificate' && product.client_id===client && movement?.network_id===network && movement.kind==='consume' && !movement.reverses_id && movement.unit_id===unit.recordID && movement.certificate_allocation_id===allocation.recordID && movement.operation_id===allocation.operation_id && (!movement.service_delivery_id || movement.service_delivery_id===delivery.recordID) && integer(movement.amount_minor)===integer(allocation.amount_minor),'Движение сертификата не совпадает с зачётом.');
    check(Number.isFinite(Date.parse(allocation.allocated_at)) && Number.isFinite(Date.parse(movement.occurred_at)) && Date.parse(allocation.allocated_at)===Date.parse(movement.occurred_at) && Date.parse(allocation.allocated_at)<=asOf,'Дата зачёта сертификата не подтверждена.');
    const unitMoves=moves.filter(row=>row.unit_id===unit.recordID),unitAllocations=allocations.filter(row=>row.unit_id===unit.recordID);
    check(unitMoves.every(row=>row.network_id===network && ['issue','consume'].includes(row.kind) && !row.reverses_id) && unitMoves.filter(row=>row.kind==='issue').length===1 && unitAllocations.every(row=>row.network_id===network && !row.reverses_id && integer(row.amount_minor)>0n),'История сертификата требует сверки.');
    const issue=unitMoves.find(row=>row.kind==='issue'),consumes=unitMoves.filter(row=>row.kind==='consume');
    check(integer(issue.amount_minor)===integer(unit.issued_minor) && integer(unit.issued_minor)>0n && consumes.length===unitAllocations.length && consumes.every(move=>unitAllocations.some(a=>a.recordID===move.certificate_allocation_id && a.product_movement_id===move.recordID && a.operation_id===move.operation_id && integer(a.amount_minor)===integer(move.amount_minor))) && consumes.reduce((sum,move)=>sum+integer(move.amount_minor),0n)+integer(unit.remaining_minor)===integer(unit.issued_minor) && integer(unit.remaining_minor)>=0n,'Остаток сертификата не подтверждён.');
    total+=integer(allocation.amount_minor);
  }
  return total;
}

/** Prove the original payment against the full client-scoped ledger; a status
 * label on a visit is not proof. Full refunds require a matching reversal. */
export function requirePayrollVisitPayment(data, {delivery, item, network, branch, client, asOf = Date.now()}) {
  check(item.sale_item_id && (!delivery.sale_item_id || delivery.sale_item_id === item.sale_item_id), 'Для оказания нет точной связи с оплаченной продажей.');
  const sold = (data.sale_items ?? []).find(row => row.recordID === item.sale_item_id);
  const sale = sold && (data.sales ?? []).find(row => row.recordID === sold.sale_id);
  check(sold?.network_id === network && sale?.network_id === network && sale.state === 'posted' && sale.client_id === client && sale.branch_id === branch && (delivery.sale_item_id ? !sale.visit_id || sale.visit_id === delivery.visit_id : sale.visit_id === delivery.visit_id) && sold.kind === 'service' && sold.service_id === delivery.service_id, 'Продажа оказания не подтверждена.');
  const total = integer(sold.final_amount_minor);
  check(total > 0n && total === integer(item.final_amount_minor), 'Не подтверждена окончательная стоимость оказания.');
  const dues = (data.receivables ?? []).filter(row => row.sale_item_id === sold.recordID);
  check(dues.length > 0 && new Set(dues.map(row=>row.recordID)).size === dues.length && dues.every(row => row.network_id === network && row.client_id === client && row.origin_branch_id === branch) && dues.reduce((sum,row)=>sum+integer(row.amount_minor),0n) === total, 'Не подтверждены обязательства по оказанию.');
  const allocations = data.payment_allocations ?? [], movements = data.money_movements ?? [];
  const sources = [{entity:'sale_items',id:sold.recordID},{entity:'sales',id:sale.recordID}];
  let paid = 0n, refunded = 0n, coveredByCertificate = 0n, coveredByBonus = 0n, restoredBonus = 0n;
  const refundedByOperation = new Map(), restoredBonusByItem = new Map(), restoredBonusByOperation = new Map();
  for (const due of dues) {
    const related = allocations.filter(row => row.receivable_id === due.recordID);
    sources.push({entity:'receivables',id:due.recordID}, ...related.map(row=>({entity:'payment_allocations',id:row.recordID})));
    check(new Set(related.map(row=>row.recordID)).size === related.length, 'Повторены записи зачёта оплаты.');
    const originals = related.filter(row => !row.reverses_id);
    let originalTotal = 0n, reversedTotal = 0n, paymentReversed=0n;
    for (const allocation of originals) {
      const movement = movements.find(row => row.recordID === allocation.money_movement_id);
      check(movements.filter(row=>row.recordID === allocation.money_movement_id).length === 1, 'Поступление повторено или отсутствует.');
      check(allocation.network_id === network && movement?.network_id === network && movement.client_id === client && movement.state === 'posted' && movement.kind === 'receipt' && affectsClientBalance(movement), 'Не подтверждено проведённое поступление по обязательству.');
      check(Number.isFinite(Date.parse(movement.occurred_at)) && Number.isFinite(Date.parse(movement.posted_at)) && Number.isFinite(Date.parse(allocation.allocated_at)) && Date.parse(movement.occurred_at) <= Date.parse(allocation.allocated_at) && Date.parse(movement.posted_at) <= Date.parse(allocation.allocated_at) && Date.parse(allocation.allocated_at) <= asOf && (!movement.visit_id || movement.visit_id === delivery.visit_id), 'Дата или связь зачёта оплаты не подтверждена.');
      sources.push({entity:'money_movements',id:movement.recordID});
      const value = integer(allocation.amount_minor);
      check(value > 0n, 'Некорректная сумма зачёта оплаты.');
      const relatedToMovement = allocations.filter(row => row.money_movement_id === movement.recordID && !row.reverses_id);
      check(relatedToMovement.every(row => row.network_id === network && integer(row.amount_minor) > 0n && dues.some(due => due.recordID === row.receivable_id) || row.network_id === network && integer(row.amount_minor) > 0n && (data.receivables ?? []).some(due => due.recordID === row.receivable_id && due.network_id === network && due.client_id === client)) && relatedToMovement.reduce((sum,row)=>sum+integer(row.amount_minor),0n) <= integer(movement.amount_minor), 'Поступление распределено неоднозначно.');
      const reversals = related.filter(row => row.reverses_id === allocation.recordID);
      const returnedReceipts=movements.filter(row=>row.reverses_id===movement.recordID && row.state==='posted');
      check(returnedReceipts.length<=1 && returnedReceipts.every(row=>reversals.some(reversal=>reversal.operation_id===row.operation_id)), 'Отмена поступления не подтверждена зачётом.');
      let reversed = 0n;
      for (const reversal of reversals) {
        check(reversal.network_id === network && reversal.money_movement_id === movement.recordID && integer(reversal.amount_minor) > 0n && reversal.operation_id && Number.isFinite(Date.parse(reversal.allocated_at)) && Date.parse(reversal.allocated_at) >= Date.parse(allocation.allocated_at) && Date.parse(reversal.allocated_at) <= asOf, 'Сторно оплаты не подтверждено.');
        const paymentReversal=movements.filter(row=>row.network_id===network && row.kind==='refund' && row.state==='posted' && row.reverses_id===movement.recordID && row.operation_id===reversal.operation_id);
        if(paymentReversal.length) {
          const returned=paymentReversal[0],allOriginal=allocations.filter(row=>row.money_movement_id===movement.recordID && !row.reverses_id),allReversed=allocations.filter(row=>row.money_movement_id===movement.recordID && row.reverses_id && row.operation_id===reversal.operation_id);
          check(paymentReversal.length===1 && returned.client_id===client && returned.visit_id===delivery.visit_id && returned.cash_branch_id===branch && returned.cash_account_id===movement.cash_account_id && affectsClientBalance(returned) && integer(returned.amount_minor)===integer(movement.amount_minor) && movement.visit_id===delivery.visit_id && movement.cash_branch_id===branch && (!returned.sale_id || returned.sale_id===sale.recordID) && !(data.refunds??[]).some(row=>row.operation_id===reversal.operation_id && row.state==='posted') && allOriginal.length>0 && allOriginal.reduce((sum,row)=>sum+integer(row.amount_minor),0n)===integer(movement.amount_minor) && allReversed.length===allOriginal.length && allOriginal.every(original=>allReversed.filter(r=>r.reverses_id===original.recordID && r.receivable_id===original.receivable_id && r.network_id===network && integer(r.amount_minor)===integer(original.amount_minor)).length===1) && Number.isFinite(Date.parse(returned.occurred_at)) && Number.isFinite(Date.parse(returned.posted_at)) && Date.parse(returned.occurred_at)>=Date.parse(movement.occurred_at) && Date.parse(returned.occurred_at)<=Date.parse(reversal.allocated_at) && Date.parse(returned.posted_at)<=Date.parse(reversal.allocated_at),'Отмена оплаты не подтверждена полностью.');
          reversed+=integer(reversal.amount_minor);paymentReversed+=integer(reversal.amount_minor);continue;
        }
        const refunds=(data.refunds ?? []).filter(row => row.network_id === network && row.state === 'posted' && row.sale_id === sale.recordID && row.branch_id === branch && row.client_id === client && row.operation_id === reversal.operation_id);
        check(refunds.length === 1 && (data.refund_items ?? []).some(row => row.network_id === network && row.refund_id === refunds[0].recordID && row.sale_item_id === sold.recordID), 'Нет подтверждённого возврата оплаты.');
        const refund = refunds[0], refundMovement = movements.find(row => row.recordID === refund.money_movement_id);
        check(refundMovement?.network_id === network && refundMovement.client_id === client && refundMovement.state === 'posted' && refundMovement.kind === 'refund' && refundMovement.operation_id === refund.operation_id && integer(refundMovement.amount_minor) === integer(refund.refund_minor), 'Нет проведённого движения возврата.');
        reversed += integer(reversal.amount_minor);
        refundedByOperation.set(reversal.operation_id,(refundedByOperation.get(reversal.operation_id) ?? 0n)+integer(reversal.amount_minor));
      }
      check(reversed <= value, 'Сторно превышает оплату.');
      originalTotal += value; reversedTotal += reversed;
    }
    const certificate=certificateCoverage(data,due,{network,branch,client,delivery,asOf});
    const bonus = bonusCoverage(data,due,{network,branch,client,delivery,sold,sale,asOf});
    sources.push(...bonus.sources);
    coveredByBonus += bonus.original;
    restoredBonus += bonus.restored;
    for (const {itemId,operationId,amount} of bonus.reversals) {
      restoredBonusByItem.set(itemId,(restoredBonusByItem.get(itemId) ?? 0n)+amount);
      restoredBonusByOperation.set(operationId,(restoredBonusByOperation.get(operationId) ?? 0n)+amount);
    }
    check(related.every(row => !row.reverses_id || originals.some(original => original.recordID === row.reverses_id)) && originalTotal-reversedTotal === integer(due.allocated_minor ?? '0') && integer(due.cancelled_minor ?? '0') === reversedTotal-paymentReversed+bonus.restored && certificate===integer(due.certificate_covered_minor ?? '0') && originalTotal-reversedTotal+certificate+bonus.original-bonus.restored+integer(due.cancelled_minor ?? '0')===integer(due.amount_minor) && integer(due.outstanding_minor ?? '0') === 0n, 'Оплата или остаток обязательства не подтверждены полностью.');
    coveredByCertificate += certificate;
    paid += originalTotal-paymentReversed+certificate+bonus.original; refunded += reversedTotal-paymentReversed;
  }
  check(paid === total, 'Услуга оплачена не полностью.');
  const refundItems=(data.refund_items ?? []).filter(row => row.network_id === network && row.sale_item_id === sold.recordID && (data.refunds ?? []).some(refund => refund.network_id === network && refund.recordID === row.refund_id && refund.state === 'posted' && refund.sale_id === sale.recordID));
  bonusCheck(refundItems.every(row => integer(row.bonus_restored_minor ?? '0') === (restoredBonusByItem.get(row.recordID) ?? 0n)),
    'Восстановление бонусов не совпадает с позициями возврата.');
  check(!refundItems.length || refunded+restoredBonus > 0n, 'Проведённый возврат не связан со сторно оплаты.');
  if (refunded+restoredBonus > 0n) {
    for (const operationId of restoredBonusByOperation.keys()) {
      const refund = (data.refunds ?? []).find(row=>row.network_id===network && row.operation_id===operationId && row.state==='posted');
      const items = (data.refund_items ?? []).filter(row=>row.network_id===network && row.refund_id===refund?.recordID);
      bonusCheck(refund && items.reduce((sum,row)=>sum+integer(row.bonus_restored_minor ?? '0'),0n) ===
        integer(refund.bonus_restored_minor ?? '0'), 'Документ возврата не совпадает с возвращёнными бонусами.');
    }
    for (const [operationId, reversed] of refundedByOperation) {
      const refund = (data.refunds ?? []).find(row => row.network_id === network && row.state === 'posted' && row.sale_id === sale.recordID && row.operation_id === operationId);
      const items=refundItems.filter(row=>row.refund_id === refund?.recordID);
      check(items.length > 0 && items.reduce((sum,row)=>sum+integer(row.refund_minor ?? '0'),0n) === reversed, 'Возврат не совпадает со сторно оплаты позиции.');
    }
    const reversals=(data.service_deliveries ?? []).filter(row=>row.reverses_id===delivery.recordID);
    const reverse=reversals[0];
    if (coveredByBonus > 0n) bonusCheck(refunded+restoredBonus === total && restoredBonus === coveredByBonus && coveredByCertificate === 0n,
      'Частичный возврат или смешанный возврат с сертификатом требует сверки бонусов.');
    check(refunded+restoredBonus === total && refundItems.reduce((sum,row)=>sum+integer(row.refund_minor ?? '0'),0n) === refunded && refundItems.reduce((sum,row)=>sum+quantity(row.quantity),0n) === quantity(delivery.quantity) && refundItems.every(row=>integer(row.cancel_obligation_minor ?? '0')===0n && integer(row.certificate_restored_minor ?? '0')===0n) && reversals.length === 1 && reverse.network_id === network && ['employee_id','branch_id','visit_id','visit_item_id','service_id','client_id','sale_item_id'].every(key=>(reverse[key]??null)===(delivery[key]??null)) && quantity(reverse.quantity)===quantity(delivery.quantity) && Number.isFinite(Date.parse(reverse.occurred_at)) && (refundedByOperation.has(reverse.operation_id)||restoredBonusByOperation.has(reverse.operation_id)), 'Возврат оказания требует отдельной сверки.');
  }
  return {moneyMinor:(paid-coveredByCertificate-coveredByBonus).toString(),certificateMinor:coveredByCertificate.toString(),
    ...(coveredByBonus > 0n ? {bonusMinor:coveredByBonus.toString()} : {}),sources};
}

/** Product consumption proves use; the original product sale must also be paid. */
export function requirePayrollProductPayment(data, {sold, sale, network, client, asOf = Date.now()}) {
  check(sold?.network_id===network && sale?.network_id===network && sale.state==='posted' && sale.client_id===client && ['package','certificate'].includes(sold.kind), 'Не подтверждена исходная продажа продукта.');
  const total=integer(sold.final_amount_minor), dues=(data.receivables??[]).filter(row=>row.sale_item_id===sold.recordID);
  check(total>0n && dues.length>0 && new Set(dues.map(row=>row.recordID)).size===dues.length && dues.every(row=>row.network_id===network && row.client_id===client && row.origin_branch_id===sale.branch_id) && dues.reduce((sum,row)=>sum+integer(row.amount_minor),0n)===total, 'Не подтверждены обязательства по продаже продукта.');
  const allocations=data.payment_allocations??[], movements=data.money_movements??[];
  check(!(data.refund_items??[]).some(item=>item.sale_item_id===sold.recordID && (data.refunds??[]).some(refund=>refund.recordID===item.refund_id && refund.state==='posted')), 'Возврат продажи продукта требует отдельной сверки.');
  for (const due of dues) {
    const related=allocations.filter(row=>row.receivable_id===due.recordID);
    check(new Set(related.map(row=>row.recordID)).size===related.length && related.length>0 && related.every(row=>row.network_id===network && !row.reverses_id && integer(row.amount_minor)>0n), 'Зачёт оплаты продукта не подтверждён.');
    let paid=0n;
    for(const allocation of related) {
      const matches=movements.filter(row=>row.recordID===allocation.money_movement_id),movement=matches[0];
      check(matches.length===1 && movement.network_id===network && movement.client_id===client && movement.kind==='receipt' && movement.state==='posted' && affectsClientBalance(movement), 'Поступление по продаже продукта не подтверждено.');
      check(Number.isFinite(Date.parse(movement.occurred_at)) && Number.isFinite(Date.parse(movement.posted_at)) && Number.isFinite(Date.parse(allocation.allocated_at)) && Date.parse(movement.occurred_at)<=Date.parse(allocation.allocated_at) && Date.parse(movement.posted_at)<=Date.parse(allocation.allocated_at) && Date.parse(allocation.allocated_at)<=asOf, 'Дата зачёта продукта не подтверждена.');
      const relatedToMovement=allocations.filter(row=>row.money_movement_id===movement.recordID && !row.reverses_id);
      check(relatedToMovement.every(row=>row.network_id===network && integer(row.amount_minor)>0n && (data.receivables??[]).some(target=>target.recordID===row.receivable_id && target.network_id===network && target.client_id===client)) && relatedToMovement.reduce((sum,row)=>sum+integer(row.amount_minor),0n)<=integer(movement.amount_minor), 'Поступление распределено неоднозначно.');
      paid+=integer(allocation.amount_minor);
    }
    check(paid===integer(due.amount_minor) && paid===integer(due.allocated_minor??'0') && integer(due.outstanding_minor??'0')===0n && integer(due.cancelled_minor??'0')===0n && integer(due.certificate_covered_minor??'0')===0n, 'Продажа продукта погашена не полностью.');
  }
}
