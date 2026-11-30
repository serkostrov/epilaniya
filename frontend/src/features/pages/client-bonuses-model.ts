import { Temporal } from "@js-temporal/polyfill";
import { api, ApiError } from "@/lib/api";
import { decimalToMinor } from "@/lib/format";
import type { ActionOutcome } from "@/lib/types";
import {
  readIntent,
  type IntentScope,
  type IntentStorage,
} from "@/features/commands/intent";

export type BonusContext = {
  userId: string;
  actorId: string;
  networkId: string;
  clientId: string;
};

export type BonusCard = {
  id: string;
  type: string;
  name: string;
  status: "active" | "inactive" | "reconciliation_required";
  sourceSystem: string;
  sourceCardId: string | null;
  sourceCardTypeId?: string | null;
  number?: string | null;
  balanceMinor: string | null;
};

export type BonusEntry = {
  id: string;
  cardId: string;
  branchId: string | null;
  kind: "credit" | "debit" | "expiry" | "reversal" | "opening";
  amountMinor: string;
  effectiveAt: string;
  reason: string;
  actorId: string | null;
  actorName?: string | null;
  sourceSystem: string;
  sourceType: string | null;
  sourceReference: string | null;
  operationId: string | null;
};

export type IssuableBonusCardType = {
  id: string;
  name: string;
  branchIds: string[];
};

export type BonusSnapshot = {
  clientId: string;
  networkId: string;
  canExport?: boolean;
  saleCards?: { cardId: string; name: string; number: string | null; balanceMinor: string }[];
  cards: BonusCard[];
  editableBranchIds: string[];
  issuableCardTypes: IssuableBonusCardType[];
  history: {
    cardId: string | null;
    entries: BonusEntry[];
    nextBeforeId: string | null;
  };
};

export type BonusDirection = "credit" | "debit";

type BonusRequestContext = {
  networkId: string;
  clientId: string;
  branchId: string;
  reason: string;
};

export type BonusAdjustment = BonusRequestContext & {
  mode: "bonus_adjust";
  cardId: string;
  direction: BonusDirection;
  amountMinor: string;
};

export type BonusIssuance = BonusRequestContext & {
  mode: "bonus_issue";
  cardTypeId: string;
};

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
const optionalId = (value: unknown) => value === null || id(value);
const minor = (value: unknown): value is string =>
  typeof value === "string" && /^(?:0|-?[1-9]\d{0,29})$/.test(value);
const text = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown) => value === null || text(value);
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export function defaultBonusExportPeriod(
  today = Temporal.Now.plainDateISO("UTC"),
) {
  const startOfMonth = today.with({ day: 1 });
  return {
    from: startOfMonth.subtract({ months: 1 }).toString(),
    through: startOfMonth.subtract({ days: 1 }).toString(),
  };
}

export function bonusExportQuery(
  networkId: string,
  cardId: string,
  from: string,
  through: string,
) {
  const dateFormat = /^(?!0000)\d{4}-\d{2}-\d{2}$/;
  if (
    !id(networkId) ||
    !id(cardId) ||
    !dateFormat.test(from) ||
    !dateFormat.test(through) ||
    from > through
  )
    return null;
  try {
    const to = Temporal.PlainDate.from(through).add({ days: 1 }).toString();
    return dateFormat.test(to) &&
      Temporal.PlainDate.from(from).toString() === from
      ? new URLSearchParams({ networkId, cardId, from, to })
      : null;
  } catch {
    return null;
  }
}

function isCard(value: unknown): value is BonusCard {
  return (
    record(value) &&
    id(value.id) &&
    text(value.type) &&
    text(value.name) &&
    text(value.sourceSystem) &&
    optionalText(value.sourceCardId) &&
    (value.sourceCardTypeId === undefined ||
      optionalText(value.sourceCardTypeId)) &&
    (value.number === undefined || optionalText(value.number)) &&
    (value.status === "reconciliation_required"
      ? value.balanceMinor === null
      : (value.status === "active" || value.status === "inactive") &&
        minor(value.balanceMinor))
  );
}

function isIssuableCardType(value: unknown): value is IssuableBonusCardType {
  return (
    record(value) &&
    id(value.id) &&
    text(value.name) &&
    value.name.trim().length > 0 &&
    Array.isArray(value.branchIds) &&
    value.branchIds.length > 0 &&
    value.branchIds.every(id)
  );
}

function isEntry(value: unknown): value is BonusEntry {
  return (
    record(value) &&
    id(value.id) &&
    id(value.cardId) &&
    optionalId(value.branchId) &&
    ["credit", "debit", "expiry", "reversal", "opening"].some(
      (kind) => kind === value.kind,
    ) &&
    minor(value.amountMinor) &&
    text(value.effectiveAt) &&
    Number.isFinite(Date.parse(value.effectiveAt)) &&
    text(value.reason) &&
    optionalId(value.actorId) &&
    (value.actorName === undefined || optionalText(value.actorName)) &&
    text(value.sourceSystem) &&
    optionalText(value.sourceType) &&
    optionalText(value.sourceReference) &&
    optionalId(value.operationId)
  );
}

function invalidResponse(message = "Не удалось подтвердить данные бонусов.") {
  return new ApiError(502, "INVALID_RESPONSE", message);
}

export async function loadClientBonuses(
  context: BonusContext,
  cardId: string,
  beforeId: string | null,
  read = api<unknown>,
  branchId?: string,
): Promise<BonusSnapshot> {
  const query = new URLSearchParams({ networkId: context.networkId });
  if (branchId) query.set("branchId", branchId);
  if (cardId) query.set("cardId", cardId);
  if (beforeId) query.set("beforeId", beforeId);
  const value = await read(`/v1/clients/${context.clientId}/bonuses?${query}`);
  const history = record(value) && value.history;
  if (
    !record(value) ||
    value.clientId !== context.clientId ||
    value.networkId !== context.networkId ||
    (value.canExport !== undefined && typeof value.canExport !== "boolean") ||
    (branchId !== undefined && (!Array.isArray(value.saleCards) ||
      !value.saleCards.every(card => record(card) && id(card.cardId) &&
        typeof card.name === "string" && (card.number === null || typeof card.number === "string") &&
        typeof card.balanceMinor === "string" && /^[1-9]\d*$/.test(card.balanceMinor)))) ||
    !Array.isArray(value.cards) ||
    !value.cards.every(isCard) ||
    new Set(value.cards.map((card) => card.id)).size !== value.cards.length ||
    !Array.isArray(value.editableBranchIds) ||
    !value.editableBranchIds.every(id) ||
    !Array.isArray(value.issuableCardTypes) ||
    !value.issuableCardTypes.every(isIssuableCardType) ||
    new Set(value.issuableCardTypes.map((type) => type.id)).size !==
      value.issuableCardTypes.length ||
    !record(history) ||
    !optionalId(history.cardId) ||
    (cardId !== "" && history.cardId !== cardId) ||
    (history.cardId !== null &&
      !value.cards.some((card) => card.id === history.cardId)) ||
    !Array.isArray(history.entries) ||
    !history.entries.every(isEntry) ||
    !history.entries.every((entry) => entry.cardId === history.cardId) ||
    new Set(history.entries.map((entry) => entry.id)).size !==
      history.entries.length ||
    !optionalId(history.nextBeforeId) ||
    (history.nextBeforeId !== null &&
      history.nextBeforeId !== history.entries.at(-1)?.id)
  )
    throw invalidResponse();
  return value as BonusSnapshot;
}

export const bonusIntentScope = (context: BonusContext): IntentScope => ({
  userId: context.userId,
  networkId: context.networkId,
  code: `WF-01:bonus-adjust:${context.actorId}:${context.clientId}`,
});

function hasRequestContext(
  value: unknown,
  context: BonusContext,
): value is BonusRequestContext & Record<string, unknown> {
  return (
    record(value) &&
    value.networkId === context.networkId &&
    value.clientId === context.clientId &&
    id(value.branchId) &&
    text(value.reason) &&
    value.reason === value.reason.trim() &&
    value.reason.length > 0 &&
    value.reason.length <= 500
  );
}

function isAdjustment(
  value: unknown,
  context: BonusContext,
): value is BonusAdjustment {
  return (
    hasRequestContext(value, context) &&
    value.mode === "bonus_adjust" &&
    id(value.cardId) &&
    (value.direction === "credit" || value.direction === "debit") &&
    minor(value.amountMinor) &&
    /^[1-9]\d{0,14}$/.test(value.amountMinor)
  );
}

function isIssuance(
  value: unknown,
  context: BonusContext,
): value is BonusIssuance {
  return (
    hasRequestContext(value, context) &&
    value.mode === "bonus_issue" &&
    id(value.cardTypeId)
  );
}

export function readBonusIntent(storage: IntentStorage, context: BonusContext) {
  return readIntent(
    storage,
    bonusIntentScope(context),
    (request) => isAdjustment(request, context) || isIssuance(request, context),
  );
}

export function makeBonusIssuance(
  context: BonusContext,
  type: IssuableBonusCardType,
  branchId: string,
  reason: string,
): BonusIssuance {
  const request: BonusIssuance = {
    mode: "bonus_issue",
    networkId: context.networkId,
    clientId: context.clientId,
    cardTypeId: type.id,
    branchId,
    reason: reason.trim(),
  };
  if (!type.branchIds.includes(branchId))
    throw new Error("Выберите тип карты, доступный в этом филиале.");
  if (!isIssuance(request, context))
    throw new Error("Укажите причину выпуска.");
  return request;
}

export function makeBonusAdjustment(
  context: BonusContext,
  card: BonusCard,
  branchId: string,
  direction: BonusDirection,
  amount: string,
  reason: string,
): BonusAdjustment {
  if (!/^\d{1,13}(?:[.,]\d{1,2})?$/.test(amount.trim()))
    throw new Error(
      "Введите число баллов с точностью до двух знаков после запятой.",
    );
  const request: BonusAdjustment = {
    mode: "bonus_adjust",
    networkId: context.networkId,
    clientId: context.clientId,
    cardId: card.id,
    branchId,
    direction,
    amountMinor: decimalToMinor(amount),
    reason: reason.trim(),
  };
  if (card.status !== "active")
    throw new Error("Бонусная карта недоступна для операции.");
  if (!id(branchId)) throw new Error("Выберите филиал.");
  if (!request.reason) throw new Error("Укажите причину.");
  if (!isAdjustment(request, context))
    throw new Error("Проверьте количество баллов и причину.");
  if (
    direction === "debit" &&
    BigInt(request.amountMinor) > BigInt(card.balanceMinor ?? "0")
  )
    throw new Error("На карте недостаточно баллов.");
  return request;
}

export function confirmBonusAdjustment(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
  context: BonusContext,
) {
  const { entry, card } = outcome.result ?? {};
  if (
    outcome.ok !== true ||
    outcome.workflow !== "WF-01" ||
    !isAdjustment(request, context) ||
    !isEntry(entry) ||
    !isCard(card) ||
    !id(outcome.operationId) ||
    card.id !== request.cardId ||
    entry.cardId !== request.cardId ||
    entry.branchId !== request.branchId ||
    entry.kind !== request.direction ||
    entry.amountMinor !==
      (request.direction === "debit"
        ? `-${request.amountMinor}`
        : request.amountMinor) ||
    entry.reason !== request.reason ||
    entry.actorId !== context.actorId ||
    entry.operationId !== outcome.operationId ||
    entry.sourceSystem !== "crm"
  )
    throw invalidResponse(
      "Сервер не подтвердил операцию. Повторите исходный запрос.",
    );
  return entry;
}

export function confirmBonusIssuance(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
  context: BonusContext,
) {
  const { card, issue } = outcome.result ?? {};
  if (
    outcome.ok !== true ||
    outcome.workflow !== "WF-01" ||
    !isIssuance(request, context) ||
    !isCard(card) ||
    card.status !== "active" ||
    card.balanceMinor !== "0" ||
    card.sourceSystem !== "crm" ||
    card.sourceCardTypeId !== request.cardTypeId ||
    !record(issue) ||
    !id(outcome.operationId) ||
    issue.operationId !== outcome.operationId ||
    issue.clientId !== request.clientId ||
    issue.branchId !== request.branchId ||
    issue.cardTypeId !== request.cardTypeId ||
    issue.reason !== request.reason ||
    issue.actorId !== context.actorId
  )
    throw invalidResponse(
      "Сервер не подтвердил выпуск карты. Повторите исходный запрос.",
    );
  return card;
}

export function activeBonusBalance(cards: BonusCard[]) {
  return cards
    .reduce(
      (total, card) =>
        card.status === "active"
          ? total + BigInt(card.balanceMinor ?? "0")
          : total,
      0n,
    )
    .toString();
}
