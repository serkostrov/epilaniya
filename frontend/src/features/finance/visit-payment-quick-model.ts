import { visitSaleLine } from "./visit-sale-line";
import { ApiError, api } from "@/lib/api";
import type { ActionOutcome, RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";
import {
  sourceCoveredVisitItem,
  visitNeedsPaymentReview,
  type VisitPaymentContext,
  type VisitReceipt,
} from "./visit-payment-context";
import type { PaymentContext, VisitPaymentPlan } from "./visit-payment-plan";
import {
  availableVisitBonusCards,
  verifyVisitBonusPayment,
  visitBonusPayment,
} from "./visit-payment-bonus-model";

export type QuickMethod =
  "cash" | "card" | "credit" | { bonusCardId: string; bonusAmount: string };

export function visitUnpostedAmount(context: VisitPaymentContext): bigint {
  return visitNeedsPaymentReview(context) ? 0n : BigInt(context.unpostedMinor ?? context.totalMinor);
}

export function remainingVisitSaleLines(items: RecordData[], context: VisitPaymentContext) {
  return items.filter(item => !item.client_product_unit_id &&
    sourceCoveredVisitItem(context, item.recordID)?.remainingMinor !== "0");
}

export function visitAmountDue(context: VisitPaymentContext): bigint {
  if (visitNeedsPaymentReview(context)) return 0n;
  if (context.hasSale) return BigInt(context.outstandingMinor);
  const total = visitUnpostedAmount(context);
  const credit = BigInt(context.eligibleCreditMinor ?? "0");
  return total > credit ? total - credit : 0n;
}

export function defaultVisitSeller(
  context: VisitPaymentContext,
  actorEmployeeId?: string,
  visitEmployeeId?: string,
): string {
  const ids = context.eligibleSellers.map((row) => row.recordID);
  if (actorEmployeeId && ids.includes(actorEmployeeId)) return actorEmployeeId;
  if (visitEmployeeId && ids.includes(visitEmployeeId)) return visitEmployeeId;
  return (
    [...ids].sort((left, right) =>
      BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0,
    )[0] ?? ""
  );
}

export function quickVisitPaymentPlan(
  record: RecordData,
  items: RecordData[],
  context: VisitPaymentContext,
  userId: string,
  method: QuickMethod,
  actions: string[],
  actorEmployeeId?: string,
): VisitPaymentPlan {
  if (
    context.actorId !== userId ||
    context.networkId !== record.network_id ||
    context.visitId !== record.recordID ||
    context.visitRevision !== record.revision ||
    context.clientId !== record.client_id ||
    context.branchId !== record.branch_id
  )
    throw new Error("Данные относятся к другому визиту. Обновите запись.");
  if (visitNeedsPaymentReview(context))
    throw new Error("Уточните подтверждённую оплату услуг");
  const due = visitAmountDue(context);
  const unposted = visitUnpostedAmount(context);
  const bonus =
    typeof method === "object"
      ? visitBonusPayment(
          availableVisitBonusCards(
            context,
            context.hasSale ? due : unposted,
          ),
          method.bonusCardId,
          method.bonusAmount,
        )
      : undefined;
  const scope: PaymentContext = {
    userId,
    networkId: context.networkId,
    branchId: context.branchId,
    visitId: context.visitId,
    clientId: context.clientId,
    employeeId: String(record.employee_id ?? ""),
  };
  const base: Draft = {
    networkId: scope.networkId,
    visitId: scope.visitId,
    clientId: context.clientId,
    expectedRevision: record.revision,
    ...(!bonus ? { requireFullSettlement: true } : {}),
  };
  const code = context.hasSale ? "WF-09" : "WF-08";
  if (!actions.includes(code))
    throw new Error(
      context.hasSale
        ? "Нет права принять оплату"
        : "Нет права провести продажу",
    );
  if (context.hasSale && due <= 0n) throw new Error("Визит уже оплачен");
  if (
    context.hasSale &&
    (context.mixedSale ?? remainingVisitSaleLines(items, context).some(item => !item.sale_item_id))
  )
    throw new Error(
      "Часть услуг ещё не проведена. Откройте все способы оплаты.",
    );
  if (
    method === "credit" &&
    (context.hasSale || due !== 0n || unposted <= 0n)
  )
    throw new Error("Аванс не покрывает все услуги визита");
  const account =
    method === "cash" || method === "card"
      ? context.quickAccounts[method]
      : null;
  if (!bonus && due > 0n && (!account || !context.category))
    throw new Error(
      "Для этого способа не настроены касса и статья. Откройте все способы оплаты.",
    );
  const payment =
    !bonus && due > 0n
      ? {
          cashAccountId: account!.recordID,
          categoryId: context.category!.recordID,
          amountMinor: due.toString(),
        }
      : undefined;
  let request: Draft;
  if (context.hasSale)
    request = bonus
      ? { ...base, branchId: scope.branchId, mode: "bonus", bonus }
      : { ...base, ...payment };
  else {
    const sellerId = defaultVisitSeller(
      context,
      actorEmployeeId,
      String(record.employee_id ?? ""),
    );
    if (!sellerId) throw new Error("В филиале нет доступного продавца");
    if (!items.length || items.length > 100 || unposted <= 0n)
      throw new Error("Добавьте услуги с положительной стоимостью");
    const serviceItems = remainingVisitSaleLines(items, context);
    if (
      !serviceItems.length ||
      items.some(
        (item) =>
          item.visit_id !== record.recordID ||
          item.network_id !== scope.networkId,
      ) ||
      serviceItems.some(
        (item) =>
          item.sale_item_id || (!item.service_id && !item.retail_item_id),
      )
    )
      throw new Error("Услуги визита изменились. Обновите запись.");
    request = {
      ...base,
      branchId: scope.branchId,
      sellerId,
      ...(record.lead_id ? { leadId: record.lead_id } : {}),
      ...(record.source_id ? { sourceId: record.source_id } : {}),
      items: serviceItems.map(visitSaleLine),
      ...(payment ? { payment } : {}),
      ...(bonus ? { bonus } : {}),
    };
  }
  return {
    version: 1,
    context: scope,
    id: crypto.randomUUID(),
    code,
    state: "unknown",
    request,
  };
}

export function quickVisitReversalPlan(
  record: RecordData,
  context: VisitPaymentContext,
  receipt: VisitReceipt,
  userId: string,
  actions: string[],
): VisitPaymentPlan {
  if (
    !actions.includes("WF-09") ||
    !receipt.canReverse ||
    !context.payments.some(
      (row) =>
        row.movementId === receipt.movementId &&
        row.revision === receipt.revision &&
        row.canReverse,
    ) ||
    context.actorId !== userId ||
    context.networkId !== record.network_id ||
    context.visitId !== record.recordID ||
    context.visitRevision !== record.revision ||
    context.branchId !== record.branch_id ||
    context.clientId !== record.client_id
  )
    throw new Error("Отмена этой оплаты недоступна. Обновите запись.");
  return {
    version: 1,
    context: {
      userId,
      networkId: context.networkId,
      branchId: context.branchId,
      visitId: context.visitId,
      clientId: context.clientId,
      employeeId: String(record.employee_id ?? ""),
    },
    id: crypto.randomUUID(),
    code: "WF-09",
    state: "unknown",
    request: {
      networkId: context.networkId,
      mode: "payment_reversal",
      clientId: context.clientId,
      visitId: context.visitId,
      moneyMovementId: receipt.movementId,
      expectedRevision: record.revision,
      expectedMovementRevision: receipt.revision,
      reason: "Отмена оплаты из записи",
    },
  };
}

export function currentVisitMatches(
  fresh: RecordData,
  original: RecordData,
  scope: PaymentContext,
): boolean {
  return (
    fresh.module === "visits" &&
    fresh.network_id === scope.networkId &&
    fresh.recordID === scope.visitId &&
    fresh.client_id === original.client_id &&
    (scope.clientId === undefined || fresh.client_id === scope.clientId) &&
    fresh.branch_id === scope.branchId &&
    fresh.employee_id === original.employee_id &&
    (scope.employeeId === undefined ||
      fresh.employee_id === scope.employeeId) &&
    Number.isSafeInteger(fresh.revision) &&
    fresh.revision >= original.revision
  );
}

/** A successful response becomes complete only after independent record readback. */
export async function verifyQuickVisitOutcome(
  plan: VisitPaymentPlan,
  original: RecordData,
  outcome: ActionOutcome,
  read = api<RecordData>,
  loadBonuses?: Parameters<typeof verifyVisitBonusPayment>[3],
) {
  const fail = () => {
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Не удалось подтвердить результат. Повторите сохранённый запрос.",
    );
  };
  if (
    !outcome.ok ||
    !outcome.operationId ||
    plan.next ||
    !["WF-08", "WF-09"].includes(plan.code)
  )
    fail();
  const context = plan.context,
    result = outcome.result ?? {},
    reverse = plan.request.mode === "payment_reversal";
  const freshVisit = await read(
    `/v1/records/visits/${context.visitId}?networkId=${context.networkId}`,
  );
  if (!currentVisitMatches(freshVisit, original, context)) fail();
  await verifyVisitBonusPayment(plan, outcome, freshVisit, loadBonuses);
  if (plan.code === "WF-08") {
    const sale = result.sale as RecordData | undefined;
    if (!sale?.recordID) fail();
    const freshSale = await read(
      `/v1/records/sales/${sale!.recordID}?networkId=${context.networkId}`,
    );
    if (
      freshSale.recordID !== sale!.recordID ||
      freshSale.module !== "sales" ||
      freshSale.network_id !== context.networkId ||
      freshSale.client_id !== original.client_id ||
      freshSale.branch_id !== context.branchId ||
      freshSale.visit_id !== context.visitId ||
      freshSale.state !== "posted" ||
      freshSale.operation_id !== outcome.operationId
    )
      fail();
  }
  const payment =
    plan.code === "WF-09" && plan.request.mode !== "bonus"
      ? plan.request
      : (plan.request.payment as Draft | undefined);
  const movement = (result.movement ??
    (result.payment as { movement?: RecordData } | undefined)?.movement) as
    RecordData | undefined;
  if (!movement?.recordID) {
    if ((plan.code === "WF-09" && !plan.request.bonus) || payment) fail();
    return freshVisit;
  }
  const fresh = await read(
    `/v1/records/money_movements/${movement.recordID}?networkId=${context.networkId}`,
  );
  if (
    fresh.module !== "money_movements" ||
    fresh.recordID !== movement.recordID ||
    fresh.network_id !== context.networkId ||
    fresh.client_id !== original.client_id ||
    fresh.cash_branch_id !== context.branchId ||
    fresh.visit_id !== context.visitId ||
    fresh.state !== "posted" ||
    fresh.kind !== (reverse ? "refund" : "receipt") ||
    fresh.operation_id !== outcome.operationId ||
    String(fresh.amount_minor) !== String(movement.amount_minor)
  )
    fail();
  if (reverse) {
    if (fresh.reverses_id !== plan.request.moneyMovementId) fail();
    const receipt = await read(
      `/v1/records/money_movements/${String(plan.request.moneyMovementId)}?networkId=${context.networkId}`,
    );
    if (
      receipt.recordID !== plan.request.moneyMovementId ||
      receipt.revision !== plan.request.expectedMovementRevision ||
      receipt.network_id !== context.networkId ||
      receipt.client_id !== original.client_id ||
      receipt.visit_id !== context.visitId ||
      receipt.kind !== "receipt" ||
      receipt.state !== "posted" ||
      receipt.reverses_id ||
      receipt.cash_account_id !== fresh.cash_account_id ||
      receipt.category_id !== fresh.category_id ||
      String(receipt.amount_minor) !== String(fresh.amount_minor)
    )
      fail();
  } else if (
    !payment ||
    fresh.cash_account_id !== payment.cashAccountId ||
    fresh.category_id !== payment.categoryId ||
    String(fresh.amount_minor) !== String(payment.amountMinor) ||
    fresh.reverses_id
  )
    fail();
  const allocations = (result.allocations ??
    (result.payment as { allocations?: RecordData[] } | undefined)
      ?.allocations) as RecordData[] | undefined;
  if (!Array.isArray(allocations) || !allocations.length) fail();
  const seen = new Set<string>();
  let sum = 0n;
  for (const row of allocations!) {
    if (!row.recordID || seen.has(row.recordID)) fail();
    seen.add(row.recordID);
    const saved = await read(
      `/v1/records/payment_allocations/${row.recordID}?networkId=${context.networkId}`,
    );
    if (
      saved.module !== "payment_allocations" ||
      saved.recordID !== row.recordID ||
      saved.network_id !== context.networkId ||
      saved.operation_id !== outcome.operationId ||
      saved.money_movement_id !==
        (reverse ? plan.request.moneyMovementId : fresh.recordID) ||
      saved.receivable_id !== row.receivable_id ||
      String(saved.amount_minor) !== String(row.amount_minor) ||
      (reverse
        ? !saved.reverses_id || saved.reverses_id !== row.reverses_id
        : Boolean(saved.reverses_id))
    )
      fail();
    sum += BigInt(String(saved.amount_minor));
    const due = await read(
      `/v1/records/receivables/${String(saved.receivable_id)}?networkId=${context.networkId}`,
    );
    if (
      due.module !== "receivables" ||
      due.recordID !== saved.receivable_id ||
      due.network_id !== context.networkId ||
      due.client_id !== original.client_id ||
      due.origin_branch_id !== context.branchId
    )
      fail();
    if (reverse) {
      const source = await read(
        `/v1/records/payment_allocations/${String(saved.reverses_id)}?networkId=${context.networkId}`,
      );
      if (
        source.module !== "payment_allocations" ||
        source.network_id !== context.networkId ||
        source.recordID !== saved.reverses_id ||
        source.money_movement_id !== plan.request.moneyMovementId ||
        source.receivable_id !== saved.receivable_id ||
        source.reverses_id ||
        String(source.amount_minor) !== String(saved.amount_minor)
      )
        fail();
    }
  }
  if (sum !== BigInt(String(fresh.amount_minor))) fail();
  return freshVisit;
}
