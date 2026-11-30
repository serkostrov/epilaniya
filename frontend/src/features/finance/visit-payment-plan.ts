import { visitSaleLine } from "./visit-sale-line";
import { canonical, retainsUnresolvedIntent } from "../commands/intent";
import type { ActionOutcome, RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";
import { isVisitBonusPayment } from "./visit-payment-bonus-model";

export type PaymentContext = {
  userId: string;
  networkId: string;
  visitId: string;
  branchId: string;
  clientId?: string;
  employeeId?: string;
};
export type VisitPaymentPlan = {
  version: 1;
  context: PaymentContext;
  id: string;
  code: "WF-05" | "WF-08" | "WF-09" | "WF-06";
  request: Draft;
  state: "unknown" | "rejected";
  next?: { code: "WF-08" | "WF-06"; request: Draft };
};
export const paymentPlanKey = (context: PaymentContext) =>
  `epilaniya:visit-payment:v1:${context.userId}:${context.networkId}:${context.visitId}`;
export const paymentOperationKey = (plan: VisitPaymentPlan) =>
  `${plan.id}:${plan.code}`;
function requestMatchesContext(
  code: string,
  request: Draft,
  context: PaymentContext,
) {
  return (
    request?.networkId === context.networkId &&
    request.visitId === context.visitId &&
    (code !== "WF-08" || request.branchId === context.branchId) &&
    (request.bonus === undefined
      ? request.mode !== "bonus"
      : isVisitBonusPayment(request.bonus) &&
        (code === "WF-08" || (code === "WF-09" && request.mode === "bonus")) &&
        request.branchId === context.branchId &&
        request.clientId === context.clientId &&
        Number.isSafeInteger(request.expectedRevision))
  );
}
export function readPaymentPlan(
  storage: Pick<Storage, "getItem">,
  context: PaymentContext,
): VisitPaymentPlan | null {
  const raw = storage.getItem(paymentPlanKey(context));
  if (!raw) return null;
  const plan = JSON.parse(raw) as VisitPaymentPlan;
  if (
    plan.version !== 1 ||
    plan.context.userId !== context.userId ||
    plan.context.networkId !== context.networkId ||
    plan.context.visitId !== context.visitId ||
    plan.context.branchId !== context.branchId ||
    (context.clientId !== undefined &&
      plan.context.clientId !== undefined &&
      plan.context.clientId !== context.clientId) ||
    (context.employeeId !== undefined &&
      plan.context.employeeId !== undefined &&
      plan.context.employeeId !== context.employeeId) ||
    (context.clientId !== undefined &&
      plan.request?.clientId !== undefined &&
      plan.request.clientId !== context.clientId) ||
    ((plan.request?.mode === "payment_reversal" ||
      plan.request?.bonus ||
      plan.next?.request?.bonus) &&
      (plan.context.clientId !== context.clientId ||
        plan.context.employeeId !== context.employeeId)) ||
    !["WF-05", "WF-08", "WF-09", "WF-06"].includes(plan.code) ||
    !["unknown", "rejected"].includes(plan.state) ||
    typeof plan.id !== "string" ||
    plan.id.length < 8 ||
    !requestMatchesContext(plan.code, plan.request, context) ||
    (plan.next &&
      (!["WF-08", "WF-06"].includes(plan.next.code) ||
        !requestMatchesContext(plan.next.code, plan.next.request, context)))
  )
    throw new Error(
      "Сохранённая оплата относится к другому контексту. Откройте исходный визит и филиал.",
    );
  return plan;
}

/** Recover display data after an unknown write without rewriting its retained command. */
export async function recoveryVisitRecord(
  storage: Pick<Storage, "getItem">,
  context: PaymentContext,
  original: RecordData,
  read: (path: string) => Promise<RecordData>,
) {
  const plan = readPaymentPlan(storage, context);
  if (plan?.state !== "unknown") return { record: original, plan };
  const fresh = await read(
    `/v1/records/visits/${context.visitId}?networkId=${context.networkId}`,
  );
  if (
    fresh.module !== "visits" ||
    fresh.recordID !== original.recordID ||
    fresh.recordID !== context.visitId ||
    fresh.network_id !== context.networkId ||
    fresh.client_id !== original.client_id ||
    fresh.branch_id !== original.branch_id ||
    fresh.branch_id !== context.branchId ||
    fresh.employee_id !== original.employee_id ||
    !Number.isSafeInteger(fresh.revision) ||
    fresh.revision < original.revision
  )
    throw new Error(
      "Сохранённая операция относится к прежнему контексту записи. Откройте исходного клиента, филиал и сотрудника.",
    );
  return { record: fresh, plan };
}
export function advancePaymentPlan(
  plan: VisitPaymentPlan,
  outcome: ActionOutcome,
): VisitPaymentPlan | null {
  if (outcome.ok !== true)
    throw new Error("Сервер не подтвердил результат операции");
  if (!plan.next) return null;
  if (!requestMatchesContext(plan.next.code, plan.next.request, plan.context))
    throw new Error("Следующий запрос относится к другому визиту или филиалу");
  const visit = outcome.result?.visit as RecordData | undefined;
  const items = outcome.result?.items as RecordData[] | undefined;
  if (
    !visit ||
    visit.recordID !== plan.context.visitId ||
    visit.branch_id !== plan.context.branchId ||
    !Number.isSafeInteger(visit.revision) ||
    !Array.isArray(items) ||
    items.some((item) => item.visit_id !== visit.recordID)
  )
    throw new Error(
      "Не удалось подтвердить сохранённые услуги визита. Повторите исходную операцию.",
    );
  const request: Draft = {
    ...plan.next.request,
    expectedRevision: visit.revision,
  };
  if (plan.next.code === "WF-08")
    request.items = items
      .filter((item) => !item.client_product_unit_id)
      .map(visitSaleLine);
  return {
    ...plan,
    code: plan.next.code,
    request,
    next: undefined,
    state: "unknown",
  };
}

export function serviceAmount(
  baseMinor: string,
  quantity: string,
  discountBps = "0",
): bigint {
  if (
    !/^\d+$/.test(baseMinor) ||
    !/^\d+(?:\.\d{1,4})?$/.test(quantity) ||
    !/^\d+$/.test(discountBps)
  )
    throw new Error("Проверьте цену и количество");
  const [whole, fraction = ""] = quantity.split(".");
  const units = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  const base = BigInt(baseMinor),
    bps = BigInt(discountBps);
  if (units <= 0n || base > 999999999999999n || bps > 10000n)
    throw new Error("Проверьте цену и количество");
  const gross = (base * units + 5000n) / 10000n;
  return (gross * (10000n - bps) + 5000n) / 10000n;
}

export function eligibleVisitCredit(
  movements: (Partial<RecordData> & Pick<RecordData, "recordID">)[],
  allocations: (Partial<RecordData> & Pick<RecordData, "recordID">)[],
  branchId: string,
  branchMode: unknown,
): bigint {
  if (!["any_branch", "origin_branch"].includes(String(branchMode)))
    throw new Error("Не задано правило зачёта аванса");
  const eligible = movements.filter(
    (row) => row.state === "posted" && row.affects_client_balance !== false,
  );
  const refundOperations = new Set(
    eligible
      .filter((row) => row.kind === "refund")
      .map((row) => row.operation_id),
  );
  return eligible
    .filter(
      (row) =>
        row.kind === "receipt" &&
        (branchMode !== "origin_branch" || row.cash_branch_id === branchId),
    )
    .reduce((sum, row) => {
      const entries = allocations.filter(
        (entry) => entry.money_movement_id === row.recordID,
      );
      const net = entries.reduce(
        (value, entry) =>
          value +
          (entry.reverses_id ? -1n : 1n) * BigInt(String(entry.amount_minor)),
        0n,
      );
      const returned = entries
        .filter(
          (entry) =>
            entry.reverses_id && refundOperations.has(entry.operation_id),
        )
        .reduce(
          (value, entry) => value + BigInt(String(entry.amount_minor)),
          0n,
        );
      const available = BigInt(String(row.amount_minor)) - net - returned;
      if (available < 0n) throw new Error("Аванс клиента требует сверки");
      return sum + available;
    }, 0n);
}

export function preservePaymentPlan(error: unknown): boolean {
  return retainsUnresolvedIntent(error, true);
}

export function matchesPaymentOperation(
  left: VisitPaymentPlan,
  right: VisitPaymentPlan,
): boolean {
  return (
    canonical(left.context) === canonical(right.context) &&
    left.id === right.id &&
    left.code === right.code &&
    canonical(left.request) === canonical(right.request) &&
    canonical(left.next) === canonical(right.next)
  );
}

export function settlePaymentPlan(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  submitted: VisitPaymentPlan,
  next: VisitPaymentPlan | null,
  isCurrent: boolean,
): boolean {
  if (!isCurrent) return false;
  const stored = readPaymentPlan(storage, submitted.context);
  if (!stored || !matchesPaymentOperation(stored, submitted)) return false;
  if (next)
    storage.setItem(paymentPlanKey(submitted.context), JSON.stringify(next));
  else storage.removeItem(paymentPlanKey(submitted.context));
  return true;
}
