import { api, ApiError } from "@/lib/api";
import { decimalToMinor } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { readIntent, type IntentScope } from "@/features/commands/intent";

export type ClientAccountContext = {
  userId: string;
  actorId: string;
  networkId: string;
  clientId: string;
  branchId: string;
};
export type ClientFinanceContext = {
  actorId: string;
  networkId: string;
  clientId: string;
  branchId: string;
  eligibleCreditMinor: string;
  outstandingMinor: string;
  receivables: RecordData[];
  sales: RecordData[];
};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
export function accountMinor(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d{1,30}$/.test(value))
    throw new Error("Не удалось подтвердить сумму счёта клиента");
  return BigInt(value);
}
export const clientAccountScope = (context: ClientAccountContext) =>
  JSON.stringify([
    context.userId,
    context.actorId,
    context.networkId,
    context.clientId,
    context.branchId,
  ]);
export const clientAccountIntentScope = (
  context: ClientAccountContext,
): IntentScope => ({
  userId: context.userId,
  networkId: context.networkId,
  code: `WF-09:client-account:${context.actorId}:${context.clientId}:${context.branchId}`,
});
export function validateClientFinanceContext(
  result: ClientFinanceContext,
  context: ClientAccountContext,
) {
  if (
    !result ||
    result.actorId !== context.actorId ||
    result.networkId !== context.networkId ||
    result.clientId !== context.clientId ||
    result.branchId !== context.branchId ||
    !Array.isArray(result.sales) ||
    !Array.isArray(result.receivables)
  )
    throw new Error("Счёт относится к другому клиенту или филиалу");
  accountMinor(result.eligibleCreditMinor);
  accountMinor(result.outstandingMinor);
  const sales = new Map<string, RecordData>();
  for (const sale of result.sales) {
    if (
      !id(sale.recordID) ||
      sales.has(sale.recordID) ||
      sale.module !== "sales" ||
      sale.network_id !== context.networkId ||
      sale.client_id !== context.clientId ||
      sale.branch_id !== context.branchId ||
      sale.state !== "posted" ||
      !Number.isSafeInteger(sale.revision) ||
      sale.revision < 1
    )
      throw new Error("Не удалось подтвердить исходные продажи клиента");
    sales.set(sale.recordID, sale);
  }
  let total = 0n;
  const seen = new Set<string>();
  for (const due of result.receivables) {
    if (
      !id(due.recordID) ||
      seen.has(due.recordID) ||
      due.module !== "receivables" ||
      due.network_id !== context.networkId ||
      due.client_id !== context.clientId ||
      due.origin_branch_id !== context.branchId ||
      !id(due.sale_id) ||
      !sales.has(due.sale_id) ||
      accountMinor(due.outstanding_minor) <= 0n
    )
      throw new Error("Не удалось подтвердить обязательства клиента");
    total += accountMinor(due.outstanding_minor);
    seen.add(due.recordID);
  }
  if (total !== accountMinor(result.outstandingMinor))
    throw new Error("Сумма обязательств клиента изменилась. Обновите счёт.");
  return result;
}
export async function loadClientFinanceContext(
  context: ClientAccountContext,
  read = api<ClientFinanceContext>,
) {
  return validateClientFinanceContext(
    await read(
      `/v1/clients/${encodeURIComponent(context.clientId)}/finance-context?${new URLSearchParams({ networkId: context.networkId, branchId: context.branchId })}`,
    ),
    context,
  );
}
export function saleOutstanding(
  data: ClientFinanceContext,
  saleId: string,
): bigint {
  return data.receivables
    .filter((row) => row.sale_id === saleId)
    .reduce((sum, row) => sum + accountMinor(row.outstanding_minor), 0n);
}
export function availableSaleCredit(
  data: ClientFinanceContext,
  saleId: string,
): bigint {
  const debt = saleOutstanding(data, saleId),
    credit = accountMinor(data.eligibleCreditMinor);
  return debt < credit ? debt : credit;
}
export function strictAccountAmount(value: string): string {
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(value.trim()))
    throw new Error("Введите сумму с точностью до копеек");
  const amount = decimalToMinor(value);
  if (BigInt(amount) <= 0n) throw new Error("Сумма должна быть больше нуля");
  return amount;
}
export function existingCreditRequest(
  context: ClientAccountContext,
  data: ClientFinanceContext,
  saleId: string,
  value: string,
) {
  validateClientFinanceContext(data, context);
  const sale = data.sales.find((row) => row.recordID === saleId);
  const amountMinor = strictAccountAmount(value);
  if (!sale || BigInt(amountMinor) > availableSaleCredit(data, saleId))
    throw new Error("Сумма превышает доступный аванс или долг продажи");
  return {
    mode: "existing_credit",
    networkId: context.networkId,
    clientId: context.clientId,
    branchId: context.branchId,
    saleId,
    amountMinor,
    expectedSaleRevision: sale.revision,
  };
}
export function topUpRequest(
  context: ClientAccountContext,
  cashAccountId: string,
  categoryId: string,
  value: string,
) {
  if (!id(cashAccountId) || !id(categoryId))
    throw new Error("Выберите кассу и статью поступления");
  return {
    networkId: context.networkId,
    clientId: context.clientId,
    cashAccountId,
    categoryId,
    amountMinor: strictAccountAmount(value),
    allocations: [],
  };
}
export function readClientAccountIntent(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  context: ClientAccountContext,
) {
  return readIntent(
    storage,
    clientAccountIntentScope(context),
    (request) =>
      request.clientId === context.clientId &&
      typeof request.amountMinor === "string" &&
      /^\d{1,15}$/.test(request.amountMinor) &&
      BigInt(request.amountMinor) > 0n &&
      (request.mode === "existing_credit"
        ? request.branchId === context.branchId &&
          id(request.saleId) &&
          Number.isSafeInteger(request.expectedSaleRevision) &&
          Number(request.expectedSaleRevision) > 0 &&
          !request.cashAccountId &&
          !request.categoryId &&
          !request.visitId
        : !request.mode &&
          !request.visitId &&
          !request.saleId &&
          id(request.cashAccountId) &&
          id(request.categoryId) &&
          Array.isArray(request.allocations) &&
          request.allocations.length === 0),
  );
}
export async function verifyTopUpMovement(
  context: ClientAccountContext,
  request: Record<string, unknown>,
  movement: RecordData | undefined,
  operationId: string | undefined,
  read = api<RecordData>,
) {
  if (!movement || !id(movement.recordID) || !operationId)
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Поступление не подтверждено. Повторите исходный запрос.",
    );
  const fresh = await read(
    `/v1/records/money_movements/${movement.recordID}?networkId=${context.networkId}`,
  );
  if (
    fresh.recordID !== movement.recordID ||
    fresh.module !== "money_movements" ||
    fresh.network_id !== context.networkId ||
    fresh.client_id !== context.clientId ||
    fresh.cash_branch_id !== context.branchId ||
    fresh.cash_account_id !== request.cashAccountId ||
    fresh.category_id !== request.categoryId ||
    fresh.amount_minor !== request.amountMinor ||
    fresh.state !== "posted" ||
    fresh.kind !== "receipt" ||
    fresh.operation_id !== operationId ||
    fresh.visit_id ||
    fresh.sale_id
  )
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Не удалось подтвердить поступление на счёт клиента",
    );
}

/** Independently read retained allocations and their authorized original sale chain. */
export async function verifyAccountCredit(
  context: ClientAccountContext,
  request: Record<string, unknown>,
  allocations: RecordData[],
  operationId: string | undefined,
  read = api<RecordData>,
) {
  const seen = new Set<string>();
  if (!operationId || !Array.isArray(allocations) || !allocations.length)
    throw new ApiError(502, "INVALID_RESPONSE", "Зачёт аванса не подтверждён");
  let sum = 0n;
  for (const row of allocations) {
    if (
      !id(row.recordID) ||
      seen.has(row.recordID) ||
      row.module !== "payment_allocations" ||
      row.network_id !== context.networkId ||
      row.operation_id !== operationId ||
      !id(row.receivable_id) ||
      !id(row.money_movement_id) ||
      row.reverses_id ||
      accountMinor(row.amount_minor) <= 0n
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Не удалось подтвердить зачёты исходного аванса",
      );
    seen.add(row.recordID);
    sum += accountMinor(row.amount_minor);
  }
  if (sum !== accountMinor(request.amountMinor))
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Зачёт аванса не совпадает с исходной суммой",
    );
  for (const row of allocations) {
    const fresh = await read(
      `/v1/records/payment_allocations/${row.recordID}?networkId=${context.networkId}`,
    );
    if (
      fresh.module !== "payment_allocations" ||
      fresh.network_id !== context.networkId ||
      fresh.recordID !== row.recordID ||
      fresh.operation_id !== operationId ||
      fresh.receivable_id !== row.receivable_id ||
      fresh.money_movement_id !== row.money_movement_id ||
      fresh.amount_minor !== row.amount_minor ||
      fresh.reverses_id
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Не удалось повторно прочитать зачёт аванса",
      );
    const due = await read(
      `/v1/records/receivables/${String(row.receivable_id)}?networkId=${context.networkId}`,
    );
    if (
      due.module !== "receivables" ||
      due.recordID !== row.receivable_id ||
      due.network_id !== context.networkId ||
      due.client_id !== context.clientId ||
      due.origin_branch_id !== context.branchId ||
      !id(due.sale_item_id)
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Зачёт относится к другому обязательству",
      );
    const item = await read(
      `/v1/records/sale_items/${due.sale_item_id}?networkId=${context.networkId}`,
    );
    if (
      item.module !== "sale_items" ||
      item.recordID !== due.sale_item_id ||
      item.network_id !== context.networkId ||
      item.sale_id !== request.saleId
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Зачёт относится к другой продаже",
      );
  }
}
