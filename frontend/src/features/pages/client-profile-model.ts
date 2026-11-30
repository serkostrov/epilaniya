import { decimalToMinor, minorToDecimal } from "@/lib/format";
import type { ActionOutcome, RecordData } from "@/lib/types";

export type ClientProfileContext = {
  userId: string;
  networkId: string;
  branchId: string;
  clientId: string;
};

export type ClientProfileDraft = {
  fullName: string;
  firstName: string;
  lastName: string;
  middleName: string;
  birthDate: string;
  personalDiscount: string;
  responsibleEmployeeId: string;
  note: string;
  phone?: string;
};

export class ClientProfileValidationError extends Error {
  constructor(
    public field: keyof ClientProfileDraft,
    message: string,
  ) {
    super(message);
    this.name = "ClientProfileValidationError";
  }
}

const fields = {
  fullName: "full_name",
  firstName: "first_name",
  lastName: "last_name",
  middleName: "middle_name",
  birthDate: "birth_date",
  personalDiscountBps: "personal_discount_bps",
  responsibleEmployeeId: "responsible_employee_id",
  note: "note",
} as const;

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
const revision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
const text = (value: unknown) => (typeof value === "string" ? value : "");

// Branch is part of the editing session, while a client itself belongs to a network.
export const clientProfileIntentScope = (context: ClientProfileContext) => ({
  userId: context.userId,
  networkId: context.networkId,
  code: `WF-01:profile:${context.branchId || "network"}:${context.clientId}`,
});

export function clientProfileDraft(client: RecordData): ClientProfileDraft {
  return {
    fullName: text(client.full_name),
    firstName: text(client.first_name),
    lastName: text(client.last_name),
    middleName: text(client.middle_name),
    birthDate: text(client.birth_date),
    personalDiscount: minorToDecimal(client.personal_discount_bps).replace(
      ".",
      ",",
    ),
    responsibleEmployeeId: text(client.responsible_employee_id),
    note: text(client.note),
    phone: "",
  };
}

export function restoredClientProfileDraft(
  client: RecordData,
  request?: Record<string, unknown>,
): ClientProfileDraft {
  const draft = clientProfileDraft(client);
  if (!request) return draft;
  for (const field of [
    "fullName",
    "firstName",
    "lastName",
    "middleName",
    "birthDate",
    "responsibleEmployeeId",
    "note",
  ] as const)
    if (typeof request[field] === "string") draft[field] = request[field];
  if (typeof request.personalDiscountBps === "string")
    draft.personalDiscount = minorToDecimal(
      request.personalDiscountBps,
    ).replace(".", ",");
  if (request.phoneChange && typeof request.phoneChange === "object")
    draft.phone = String((request.phoneChange as Record<string, unknown>).value ?? "");
  return draft;
}

/** Send only explicit edits; viewing a legacy name never guesses its parts. */
export function clientProfileRequest(
  context: ClientProfileContext,
  client: RecordData,
  draft: ClientProfileDraft,
  editableFields: readonly string[],
): Record<string, unknown> | null {
  if (!validClientProfileRecord(client, context))
    throw new Error(
      "Данные не соответствуют открытой карточке клиента. Обновите карточку.",
    );
  const original = clientProfileDraft(client);
  const request: Record<string, unknown> = {
    networkId: context.networkId,
    clientId: context.clientId,
    expectedRevision: client.revision,
  };
  for (const field of [
    "fullName",
    "firstName",
    "lastName",
    "middleName",
    "birthDate",
    "responsibleEmployeeId",
    "note",
  ] as const) {
    if (!editableFields.includes(field)) continue;
    const value = field === "note" ? draft[field] : draft[field].trim();
    if (value === original[field]) continue;
    if (field === "fullName" && !value)
      throw new ClientProfileValidationError(
        "fullName",
        "Укажите имя клиента.",
      );
    if (field === "birthDate" && !validDate(value))
      throw new ClientProfileValidationError(
        "birthDate",
        "Укажите корректную дату рождения. Удаление даты пока недоступно.",
      );
    if (field === "responsibleEmployeeId" && !id(value))
      throw new ClientProfileValidationError(
        "responsibleEmployeeId",
        "Выберите ответственного сотрудника. Удаление назначения пока недоступно.",
      );
    request[field] = value;
  }
  if (
    editableFields.includes("personalDiscountBps") &&
    draft.personalDiscount !== original.personalDiscount
  ) {
    let bps: string;
    try {
      bps = decimalToMinor(draft.personalDiscount);
    } catch {
      throw new ClientProfileValidationError(
        "personalDiscount",
        "Введите скидку с точностью до 0,01%.",
      );
    }
    if (BigInt(bps) > 10000n)
      throw new ClientProfileValidationError(
        "personalDiscount",
        "Скидка должна быть от 0 до 100%.",
      );
    if (bps !== String(client.personal_discount_bps ?? ""))
      request.personalDiscountBps = bps;
  }
  if (editableFields.includes("phone") && draft.phone?.trim()) {
    const value = draft.phone.trim();
    if (value.length > 64)
      throw new ClientProfileValidationError("phone", "Укажите корректный телефон.");
    request.phoneChange = { value };
  }
  if (Object.keys(request).length === 3) return null;
  if (!validClientProfileRequest(request, context))
    throw new Error(
      "Данные не соответствуют открытой карточке клиента. Обновите карточку.",
    );
  return request;
}

function validDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export function validClientProfileRequest(
  request: Record<string, unknown>,
  context: ClientProfileContext,
) {
  const edits = Object.keys(request).filter(
    (key) => !["networkId", "clientId", "expectedRevision"].includes(key),
  );
  return (
    request.networkId === context.networkId &&
    request.clientId === context.clientId &&
    id(request.networkId) &&
    id(request.clientId) &&
    revision(request.expectedRevision) &&
    edits.length > 0 &&
    edits.every((key) => key === "phoneChange" || Object.hasOwn(fields, key)) &&
    edits.every((key) => key === "phoneChange" || typeof request[key] === "string") &&
    (request.phoneChange === undefined || validFirstPhone(request.phoneChange)) &&
    ["firstName", "lastName", "middleName"].every(
      (key) => request[key] === undefined || String(request[key]).length <= 120,
    ) &&
    (request.fullName === undefined ||
      Boolean(text(request.fullName).trim())) &&
    (request.birthDate === undefined || validDate(request.birthDate)) &&
    (request.responsibleEmployeeId === undefined ||
      id(request.responsibleEmployeeId)) &&
    (request.personalDiscountBps === undefined ||
      /^(0|[1-9]\d{0,3}|10000)$/.test(String(request.personalDiscountBps)))
  );
}

function validFirstPhone(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const change = value as Record<string, unknown>;
  return Object.keys(change).length === 1 && typeof change.value === "string" &&
    change.value.trim() === change.value && change.value.length > 0 && change.value.length <= 64;
}

export function validClientProfileRecord(
  value: unknown,
  context: ClientProfileContext,
): value is RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const client = value as RecordData;
  return (
    client.module === "clients" &&
    client.network_id === context.networkId &&
    client.recordID === context.clientId &&
    revision(client.revision)
  );
}

export function confirmedClientProfileResult(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
  context: ClientProfileContext,
) {
  const client = outcome.result?.client;
  if (
    outcome.ok !== true ||
    !validClientProfileRecord(client, context) ||
    client.revision <= Number(request.expectedRevision)
  )
    return null;
  for (const [input, field] of Object.entries(fields)) {
    if (
      Object.hasOwn(request, input) &&
      String(client[field] ?? "") !== request[input]
    )
      return null;
  }
  return client;
}
