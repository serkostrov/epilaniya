import { ApiError } from "@/lib/api";
import { decimalToMinor } from "@/lib/format";
import type { ActionOutcome, RecordData } from "@/lib/types";
import {
  loadVisitPaymentContext,
  type VisitBonusCard,
  type VisitBonusPayment,
  type VisitPaymentContext,
} from "./visit-payment-context";
import type { VisitPaymentPlan } from "./visit-payment-plan";

export function availableVisitBonusCards(
  context: VisitPaymentContext,
  due: bigint,
) {
  if (due <= 0n) return [];
  return (context.bonusCards ?? [])
    .filter((card) => BigInt(card.maximumMinor) > 0n)
    .map((card) =>
      BigInt(card.maximumMinor) > due
        ? { ...card, maximumMinor: due.toString() }
        : card,
    );
}

export function visitBonusPayment(
  cards: VisitBonusCard[],
  cardId: string,
  amount: string,
): VisitBonusPayment {
  const card = cards.find((item) => item.cardId === cardId);
  if (!card) throw new Error("Выберите доступную бонусную карту");
  const amountMinor = decimalToMinor(amount);
  if (BigInt(amountMinor) <= 0n)
    throw new Error("Укажите сумму оплаты бонусами");
  if (BigInt(amountMinor) > BigInt(card.maximumMinor))
    throw new Error("Сумма превышает доступный лимит бонусов. Обновите визит.");
  return { cardId, amountMinor };
}

export function isVisitBonusPayment(
  value: unknown,
): value is VisitBonusPayment {
  const bonus = value as Partial<VisitBonusPayment> | null;
  return Boolean(
    bonus &&
    typeof bonus.cardId === "string" &&
    /^[1-9]\d{0,18}$/.test(bonus.cardId) &&
    typeof bonus.amountMinor === "string" &&
    /^[1-9]\d{0,14}$/.test(bonus.amountMinor),
  );
}

export async function verifyVisitBonusPayment(
  plan: VisitPaymentPlan,
  outcome: ActionOutcome,
  fresh: RecordData,
  load = loadVisitPaymentContext,
) {
  const expected = plan.request.bonus;
  if (expected === undefined) return;
  const { networkId, userId, visitId, clientId, branchId } = plan.context;
  const actual = outcome.result?.bonus as Record<string, unknown> | undefined;
  const fail = () =>
    new ApiError(
      502,
      "INVALID_RESPONSE",
      "Не удалось подтвердить оплату бонусами. Повторите сохранённый запрос.",
    );
  if (
    !outcome.ok ||
    outcome.workflow !== plan.code ||
    !isVisitBonusPayment(expected) ||
    !actual ||
    actual.cardId !== expected.cardId ||
    actual.amountMinor !== expected.amountMinor ||
    actual.visitId !== visitId ||
    actual.clientId !== clientId ||
    actual.branchId !== branchId ||
    typeof actual.entryId !== "string" ||
    !/^[1-9]\d{0,18}$/.test(actual.entryId) ||
    typeof outcome.operationId !== "string" ||
    !/^[1-9]\d{0,18}$/.test(outcome.operationId) ||
    actual.operationId !== outcome.operationId ||
    fresh.recordID !== visitId ||
    fresh.network_id !== networkId ||
    fresh.client_id !== clientId ||
    fresh.branch_id !== branchId
  )
    throw fail();
  const context = await load(fresh, networkId, userId);
  if (
    !context.bonusPayments?.some(
      (payment) =>
        payment.cardId === expected.cardId &&
        payment.amountMinor === expected.amountMinor &&
        payment.entryId === actual.entryId &&
        payment.operationId === outcome.operationId,
    )
  )
    throw fail();
}
