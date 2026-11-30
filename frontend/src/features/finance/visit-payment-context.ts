import { api, ApiError } from "@/lib/api";
import type { RecordData } from "@/lib/types";

export type VisitPaymentContext = {
  actorId: string;
  networkId: string;
  visitId: string;
  visitRevision: number;
  clientId: string;
  branchId: string;
  eligibleCreditMinor: string | null;
  totalMinor: string;
  outstandingMinor: string;
  quotedVisitMinor?: string;
  unpostedMinor?: string | null;
  sourceCoverageReviewRequired?: boolean;
  sourceCoverage?: VisitSourceCoverageLine[];
  hasSale: boolean;
  mixedSale?: boolean;
  eligibleSellers: RecordData[];
  quickAccounts: { cash: RecordData | null; card: RecordData | null };
  category: RecordData | null;
  payments: VisitReceipt[];
  bonusCards?: VisitBonusCard[];
  bonusPayments?: VisitBonusReceipt[];
  serviceCompletion?: ServiceCompletion | null;
  procedureCoverage:
    | null
    | {
        visitItemId: string;
        requiredQuantity: string | null;
        coveredQuantity: string;
        fullyCovered: boolean;
      }[];
};

export type VisitSourceCoverageLine = {
  visitItemId: string;
  priceMinor: string;
  coveredMinor: string;
  cashMinor: string;
  packageMinor: string;
  coveredQuantity: string;
  remainingMinor: string;
  remainingQuantity: string;
};

export type ServiceCompletionLine = {
  visitItemId: string;
  serviceId: string;
  requiredQuantity: string | null;
  deliveredQuantity: string | null;
  kind: "procedure" | "sale" | "certificate" | "unassigned";
  state: "pending" | "delivered" | "requires_review";
};
export type ServiceCompletion = {
  canComplete: boolean;
  blockedReason: string | null;
  completed: boolean;
  lines: ServiceCompletionLine[];
};

export type VisitReceipt = {
  movementId: string;
  revision: number;
  amountMinor: string;
  accountId: string;
  accountKind: "cash" | "acquiring" | "bank" | "unknown";
  canReverse: boolean;
  unavailableReason?: string;
};

export type VisitBonusPayment = { cardId: string; amountMinor: string };

export type VisitBonusCard = {
  cardId: string;
  name: string;
  number: string | null;
  balanceMinor: string;
  maximumMinor: string;
};

export type VisitBonusReceipt = VisitBonusPayment & {
  entryId: string;
  operationId: string;
  restoredMinor?: string;
};

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
const minor = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,30}$/.test(value);

function validSourceCoverage(context: VisitPaymentContext) {
  const { quotedVisitMinor, unpostedMinor, sourceCoverageReviewRequired, sourceCoverage } = context;
  if ([quotedVisitMinor, unpostedMinor, sourceCoverageReviewRequired, sourceCoverage].every(value => value === undefined))
    return true;
  const quantity = (value: unknown) =>
    typeof value === "string" && /^\d{1,15}(?:\.\d{1,4})?$/.test(value);
  return (
    minor(quotedVisitMinor) &&
    typeof sourceCoverageReviewRequired === "boolean" &&
    (sourceCoverageReviewRequired ? unpostedMinor === null : minor(unpostedMinor)) &&
    Array.isArray(sourceCoverage) &&
    sourceCoverage.every(line => line && validId(line.visitItemId) &&
      [line.priceMinor, line.coveredMinor, line.cashMinor, line.packageMinor, line.remainingMinor].every(minor) &&
      quantity(line.coveredQuantity) && quantity(line.remainingQuantity) &&
      BigInt(line.coveredMinor) === BigInt(line.cashMinor) + BigInt(line.packageMinor) &&
      BigInt(line.priceMinor) === BigInt(line.coveredMinor) + BigInt(line.remainingMinor)) &&
    new Set(sourceCoverage.map(line => line.visitItemId)).size === sourceCoverage.length
  );
}

export function visitNeedsPaymentReview(context: VisitPaymentContext) {
  return context.unpostedMinor === null || context.sourceCoverageReviewRequired === true;
}

export function hasConfirmedSourceCoverage(context: VisitPaymentContext) {
  return Boolean(context.sourceCoverage?.some(line =>
    BigInt(line.coveredMinor) > 0n || Number(line.coveredQuantity) > 0,
  ));
}

export function sourceCoveredVisitItem(context: VisitPaymentContext, visitItemId: string) {
  return context.sourceCoverage?.find(line => line.visitItemId === visitItemId);
}

function validBonuses(result: VisitPaymentContext) {
  const cards = result.bonusCards;
  const payments = result.bonusPayments;
  return (
    (cards === undefined ||
      (Array.isArray(cards) &&
        cards.every(
          (card) =>
            card &&
            validId(card.cardId) &&
            typeof card.name === "string" &&
            (card.number === null || typeof card.number === "string") &&
            minor(card.balanceMinor) &&
            minor(card.maximumMinor) &&
            BigInt(card.maximumMinor) <= BigInt(card.balanceMinor),
        ) &&
        new Set(cards.map((card) => card.cardId)).size === cards.length)) &&
    (payments === undefined ||
      (Array.isArray(payments) &&
        payments.every(
          (entry) =>
            entry &&
            validId(entry.cardId) &&
            validId(entry.entryId) &&
            validId(entry.operationId) &&
            minor(entry.amountMinor) &&
            BigInt(entry.amountMinor) > 0n &&
            (entry.restoredMinor === undefined ||
              (minor(entry.restoredMinor) &&
                BigInt(entry.restoredMinor) <= BigInt(entry.amountMinor))),
        ) &&
        new Set(payments.map((entry) => entry.entryId)).size ===
          payments.length))
  );
}

export function validateVisitPaymentContext(
  result: VisitPaymentContext,
  record: RecordData,
  networkId: string,
  actorId: string,
) {
  const ids = new Set<string>();
  const sellerIds = new Set<string>();
  const paymentIds = new Set<string>();
  if (
    !result ||
    result.actorId !== actorId ||
    result.networkId !== networkId ||
    result.visitId !== record.recordID ||
    result.clientId !== record.client_id ||
    result.branchId !== record.branch_id ||
    result.visitRevision !== record.revision ||
    !minor(result.totalMinor) ||
    !minor(result.outstandingMinor) ||
    typeof result.hasSale !== "boolean" ||
    (result.mixedSale !== undefined && typeof result.mixedSale !== "boolean") ||
    !validSourceCoverage(result) ||
    !validBonuses(result) ||
    !Array.isArray(result.eligibleSellers) ||
    result.eligibleSellers.some((seller) => {
      const invalid =
        !seller ||
        !validId(seller.recordID) ||
        sellerIds.has(seller.recordID) ||
        seller.module !== "employees" ||
        seller.network_id !== networkId ||
        seller.status !== "active";
      sellerIds.add(seller?.recordID);
      return invalid;
    }) ||
    !result.quickAccounts ||
    (["cash", "card"] as const).some((kind) => {
      const account = result.quickAccounts[kind];
      return (
        account !== null &&
        (!account ||
          !validId(account.recordID) ||
          account.module !== "cash_accounts" ||
          account.network_id !== networkId ||
          account.branch_id !== record.branch_id ||
          account.active !== true ||
          account.kind !== (kind === "cash" ? "cash" : "acquiring"))
      );
    }) ||
    (result.category !== null &&
      (!result.category ||
        !validId(result.category.recordID) ||
        result.category.module !== "finance_categories" ||
        result.category.network_id !== networkId ||
        result.category.active !== true ||
        result.category.kind !== "income")) ||
    !Array.isArray(result.payments) ||
    result.payments.some((payment) => {
      const invalid =
        !payment ||
        !validId(payment.movementId) ||
        paymentIds.has(payment.movementId) ||
        !validId(payment.accountId) ||
        !Number.isSafeInteger(payment.revision) ||
        payment.revision < 1 ||
        !minor(payment.amountMinor) ||
        BigInt(payment.amountMinor) <= 0n ||
        !["cash", "acquiring", "bank", "unknown"].includes(
          payment.accountKind,
        ) ||
        typeof payment.canReverse !== "boolean" ||
        (payment.unavailableReason !== undefined &&
          typeof payment.unavailableReason !== "string");
      paymentIds.add(payment?.movementId);
      return invalid;
    }) ||
    (result.serviceCompletion != null &&
      !validServiceCompletion(result.serviceCompletion)) ||
    (result.eligibleCreditMinor !== null &&
      (typeof result.eligibleCreditMinor !== "string" ||
        !/^\d{1,30}$/.test(result.eligibleCreditMinor))) ||
    (result.procedureCoverage !== null &&
      (!Array.isArray(result.procedureCoverage) ||
        result.procedureCoverage.some((row) => {
          const invalid =
            !row ||
            typeof row.visitItemId !== "string" ||
            !/^[1-9]\d{0,18}$/.test(row.visitItemId) ||
            ids.has(row.visitItemId) ||
            (row.requiredQuantity !== null &&
              (typeof row.requiredQuantity !== "string" ||
                !/^\d{1,15}\.\d{4}$/.test(row.requiredQuantity))) ||
            typeof row.coveredQuantity !== "string" ||
            !/^\d{1,15}\.\d{4}$/.test(row.coveredQuantity) ||
            typeof row.fullyCovered !== "boolean" ||
            (row.fullyCovered &&
              (row.requiredQuantity === null ||
                row.requiredQuantity === "0.0000" ||
                row.coveredQuantity !== row.requiredQuantity));
          ids.add(row?.visitItemId);
          return invalid;
        })))
  )
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Не удалось подтвердить данные оплаты текущего визита",
    );
  return result;
}

export function validServiceCompletion(value: ServiceCompletion): boolean {
  const ids = new Set<string>();
  const qty = (v: unknown) =>
    v === null || (typeof v === "string" && /^\d{1,15}\.\d{4}$/.test(v));
  return Boolean(
    value &&
    typeof value.canComplete === "boolean" &&
    typeof value.completed === "boolean" &&
    (value.blockedReason === null || typeof value.blockedReason === "string") &&
    Array.isArray(value.lines) &&
    value.lines.every((line) => {
      if (
        !line ||
        !validId(line.visitItemId) ||
        ids.has(line.visitItemId) ||
        !validId(line.serviceId) ||
        !qty(line.requiredQuantity) ||
        !qty(line.deliveredQuantity) ||
        !["procedure", "sale", "certificate", "unassigned"].includes(
          line.kind,
        ) ||
        !["pending", "delivered", "requires_review"].includes(line.state)
      )
        return false;
      ids.add(line.visitItemId);
      return true;
    }),
  );
}

export async function loadVisitPaymentContext(
  record: RecordData,
  networkId: string,
  actorId: string,
) {
  return validateVisitPaymentContext(
    await api<VisitPaymentContext>(
      `/v1/visits/${record.recordID}/payment-context?networkId=${networkId}`,
    ),
    record,
    networkId,
    actorId,
  );
}

export function procedureCoverageLabel(context?: VisitPaymentContext) {
  const rows = context?.procedureCoverage;
  if (!rows?.length) return null;
  if (rows.every((row) => row.fullyCovered))
    return "Услуги списаны с абонемента";
  if (rows.some((row) => row.coveredQuantity !== "0.0000"))
    return "Часть услуг списана с абонемента";
  return null;
}
