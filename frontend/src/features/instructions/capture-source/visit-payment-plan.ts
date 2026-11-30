import { unknownOutcome } from "@/features/commands/intent";
import type { ActionOutcome, RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";

export type PaymentContext = {
  userId: string;
  networkId: string;
  visitId: string;
  branchId: string;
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
    (code !== "WF-08" || request.branchId === context.branchId)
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
      .map((item) => ({
        kind: "service",
        serviceId: item.service_id,
        quantity: item.quantity,
        discountBps: item.discount_bps,
        visitItemId: item.recordID,
      }));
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
  const value = error as { status?: number; code?: string };
  return (
    unknownOutcome(error) ||
    value.status === 401 ||
    value.status === 403 ||
    ["CONCURRENT_UPDATE", "ACTOR_CHANGED"].includes(value.code ?? "")
  );
}
