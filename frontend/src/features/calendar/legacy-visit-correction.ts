import { Temporal } from "@js-temporal/polyfill";
import { dateLabel } from "@/lib/format";
import type { ActionOutcome, RecordData } from "@/lib/types";
import type { IntentScope } from "@/features/commands/intent";

export const correctionFields = [
  "startsAtLocal",
  "clientName",
  "employeeName",
  "status",
  "serviceNames",
  "note",
  "clientId",
] as const;
export type CorrectionField = (typeof correctionFields)[number];
export type CorrectionPatch = Partial<{
  startsAtLocal: string | null;
  clientName: string | null;
  employeeName: string | null;
  status: string | null;
  serviceNames: string[] | null;
  note: string | null;
  clientId: string | null;
}>;
type Correction = {
  startsAtLocal: string;
  clientName: string;
  employeeName: string;
  status: string;
  serviceNames: string[];
  note: string;
  clientId: string;
};
export type CorrectionDraft = {
  values: Omit<Correction, "serviceNames"> & { serviceNames: string };
  overridden: Record<CorrectionField, boolean>;
  reason: string;
};
export type CorrectionRequest = {
  networkId: string;
  legacyVisitId: string;
  expectedRevision: number;
  reason: string;
  patch: CorrectionPatch;
};
export type CorrectionErrors = Partial<
  Record<CorrectionField | "reason" | "form", string>
>;

const own = (value: object, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const sourceText = (value: unknown) =>
  typeof value === "string"
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";

export function sourceVisitFields(record: RecordData): Record<string, unknown> {
  let raw = record.source_visit_json;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function sourcePaymentLabel(record: RecordData): string {
  return sourceText(sourceVisitFields(record).paid_fully_label);
}

export function sourceVisitValue(
  record: RecordData,
  field:
    | "specialization"
    | "phone"
    | "email"
    | "created_by"
    | "created_at_local"
    | "source"
    | "client_category"
    | "information_status"
    | "information_name"
    | "information_date",
): string {
  return sourceText(sourceVisitFields(record)[field]);
}
const positiveId = (value: unknown) =>
  typeof value === "string" &&
  /^\d{1,20}$/.test(value) &&
  BigInt(value) > 0n &&
  BigInt(value) <= 9223372036854775807n;
const same = (a: string | string[], b: string | string[]) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((item, index) => item === b[index])
    : a === b;

export function sourceServiceNames(value: unknown): string[] {
  let rows = value;
  if (typeof rows === "string") {
    try {
      rows = JSON.parse(rows);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) =>
      typeof row === "string"
        ? row
        : row && typeof row === "object" && "service_name" in row
          ? text(row.service_name)
          : "",
    )
    .filter(Boolean);
}

export function sourceServicePrices(
  value: unknown,
): { name: string; price: string; basePrice: string }[] {
  let rows = value;
  if (typeof rows === "string") {
    try {
      rows = JSON.parse(rows);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const name = text(row.service_name);
    const price = sourceText(row.final_price_rub);
    const basePrice = sourceText(row.base_price_rub);
    return name && (price || basePrice) ? [{ name, price, basePrice }] : [];
  });
}

export function sourceLegacyValues(record: RecordData): Correction {
  return {
    startsAtLocal: text(record.starts_at_local),
    clientName: text(record.client_name),
    employeeName: text(record.employee_name),
    status: text(record.status),
    serviceNames: sourceServiceNames(record.services_json),
    note: sourceText(sourceVisitFields(record).comment),
    clientId: "",
  };
}

export function operatorCorrection(record: RecordData): Partial<Correction> {
  let raw = record.operator_correction_json;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const values = raw as Record<string, unknown>;
  const correction: Partial<Correction> = {};
  for (const field of correctionFields) {
    if (!own(values, field)) continue;
    if (field === "serviceNames") {
      if (
        Array.isArray(values[field]) &&
        values[field].every((item) => typeof item === "string")
      )
        correction.serviceNames = values[field] as string[];
    } else if (typeof values[field] === "string") {
      correction[field] = values[field] as string;
    }
  }
  return correction;
}

export function effectiveLegacyValues(record: RecordData): Correction {
  const source = sourceLegacyValues(record);
  const correction = operatorCorrection(record);
  const fallback = { ...source, ...correction };
  return {
    startsAtLocal:
      text(record.effective_starts_at_local) || fallback.startsAtLocal,
    clientName:
      typeof record.effective_client_name === "string"
        ? record.effective_client_name
        : fallback.clientName,
    employeeName:
      typeof record.effective_employee_name === "string"
        ? record.effective_employee_name
        : fallback.employeeName,
    status:
      typeof record.effective_status === "string"
        ? record.effective_status
        : fallback.status,
    serviceNames:
      Array.isArray(record.effective_service_names) &&
      record.effective_service_names.every((item) => typeof item === "string")
        ? (record.effective_service_names as string[])
        : fallback.serviceNames,
    note:
      typeof record.effective_note === "string"
        ? record.effective_note
        : fallback.note,
    clientId: own(record, "effective_client_id")
      ? text(record.effective_client_id)
      : fallback.clientId,
  };
}

export function correctionDraft(record: RecordData): CorrectionDraft {
  const values = effectiveLegacyValues(record);
  const correction = operatorCorrection(record);
  return {
    values: { ...values, serviceNames: values.serviceNames.join("\n") },
    overridden: Object.fromEntries(
      correctionFields.map((field) => [field, own(correction, field)]),
    ) as Record<CorrectionField, boolean>,
    reason: "",
  };
}

function validLocalStart(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)) return false;
  try {
    return Temporal.PlainDateTime.from(value).year > 0;
  } catch {
    return false;
  }
}

/** Format a source wall time without shifting it to the browser's time zone. */
export function sourceLocalDateLabel(value: string) {
  if (!value) return "Время не указано";
  return validLocalStart(value) ? dateLabel(`${value}Z`, "UTC", true) : value.replace("T", " ");
}

function normalizeValue(
  field: CorrectionField,
  value: string,
): string | string[] {
  if (field === "startsAtLocal")
    return value.length === 16 ? `${value}:00` : value;
  if (field === "serviceNames")
    return value
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
  return field === "note" ? value : value.trim();
}

function fieldError(
  field: CorrectionField,
  value: string | string[],
): string | undefined {
  if (field === "startsAtLocal")
    return validLocalStart(value as string)
      ? undefined
      : "Укажите реальную местную дату и время";
  if (field === "serviceNames")
    return (value as string[]).length <= 50 &&
      (value as string[]).every((item) => item.length <= 240)
      ? undefined
      : "Не более 50 названий длиной до 240 символов";
  if (field === "clientId")
    return value === "" || positiveId(value)
      ? undefined
      : "Выберите доступную карточку клиента";
  if (field === "note")
    return (value as string).length <= 4000
      ? undefined
      : "Не более 4000 символов";
  return (value as string).length > 0 && (value as string).length <= 240
    ? undefined
    : "Укажите текст длиной до 240 символов";
}

export function buildCorrectionRequest(
  record: RecordData,
  draft: CorrectionDraft,
  networkId: string,
): { request?: CorrectionRequest; errors: CorrectionErrors } {
  const source = sourceLegacyValues(record);
  const current = operatorCorrection(record);
  const patch: CorrectionPatch = {};
  const errors: CorrectionErrors = {};
  for (const field of correctionFields) {
    const hadOverride = own(current, field);
    if (!draft.overridden[field]) {
      if (hadOverride) (patch as Record<string, unknown>)[field] = null;
      continue;
    }
    const next = normalizeValue(field, draft.values[field]);
    if (field === "clientId" && next === "") {
      if (hadOverride) patch.clientId = null;
      continue;
    }
    const invalid = fieldError(field, next);
    if (invalid) {
      errors[field] = invalid;
      continue;
    }
    if (hadOverride && same(next, current[field] as string | string[])) {
      continue;
    }
    if (same(next, source[field])) {
      if (hadOverride) (patch as Record<string, unknown>)[field] = null;
    } else {
      (patch as Record<string, unknown>)[field] = next;
    }
  }
  if (Object.keys(patch).length === 0 && Object.keys(errors).length === 0)
    errors.form = "Изменений нет";
  const reason = draft.reason.trim();
  if (Object.keys(patch).length && (!reason || reason.length > 1000))
    errors.reason = "Укажите причину длиной до 1000 символов";
  if (Object.keys(errors).length) return { errors };
  return {
    errors,
    request: {
      networkId,
      legacyVisitId: record.recordID,
      expectedRevision: record.revision,
      reason,
      patch,
    },
  };
}

export function canCorrectLegacyVisit(actions: string[]): boolean {
  return actions.includes("WF-34");
}

export function correctionIntentScope(
  userId: string,
  networkId: string,
  branchId: string,
  legacyVisitId: string,
): IntentScope {
  return { userId, networkId, code: `WF-34:${branchId}:${legacyVisitId}` };
}

export function validCorrectionRequest(
  request: Record<string, unknown>,
  networkId: string,
  legacyVisitId: string,
): request is CorrectionRequest {
  if (
    Object.keys(request).sort().join(",") !==
      "expectedRevision,legacyVisitId,networkId,patch,reason" ||
    request.networkId !== networkId ||
    request.legacyVisitId !== legacyVisitId ||
    !Number.isSafeInteger(request.expectedRevision) ||
    Number(request.expectedRevision) < 1 ||
    typeof request.reason !== "string" ||
    !request.reason.trim() ||
    request.reason.length > 1000 ||
    !request.patch ||
    typeof request.patch !== "object" ||
    Array.isArray(request.patch)
  )
    return false;
  const patch = request.patch as Record<string, unknown>;
  if (Object.keys(patch).length === 0) return false;
  for (const [field, value] of Object.entries(patch)) {
    if (!correctionFields.includes(field as CorrectionField)) return false;
    if (value === null) continue;
    if (field === "serviceNames") {
      if (
        !Array.isArray(value) ||
        value.length > 50 ||
        value.some(
          (item) =>
            typeof item !== "string" || !item.trim() || item.length > 240,
        )
      )
        return false;
    } else if (
      typeof value !== "string" ||
      (field === "clientId" && !positiveId(value)) ||
      fieldError(field as CorrectionField, value)
    )
      return false;
  }
  return true;
}

export function confirmedCorrectionResult(
  outcome: ActionOutcome,
  legacyVisitId: string,
  expectedRevision: number,
  branchId: string,
  networkId: string,
): RecordData | null {
  const record = outcome.result?.legacyVisit as RecordData | undefined;
  return outcome.ok === true &&
    outcome.workflow === "WF-34" &&
    record?.recordID === legacyVisitId &&
    String(record.branch_id) === branchId &&
    String(record.network_id) === networkId &&
    Number.isSafeInteger(record.revision) &&
    record.revision === expectedRevision + 1
    ? record
    : null;
}

export function matchesLegacySelection(
  current: { scope: string; record: RecordData } | undefined,
  scope: string,
  recordID: string,
  expectedRevision: number,
) {
  return (
    current?.scope === scope &&
    current.record.recordID === recordID &&
    current.record.revision === expectedRevision
  );
}

/** An unresolved operation must retain its exact body and key until resolved. */
export function canReloadLegacyCorrection({ intentLoaded, storageError, intentState, pending, reloading }: {
  intentLoaded: boolean;
  storageError: boolean;
  intentState?: string;
  pending: boolean;
  reloading: boolean;
}) {
  return intentLoaded && !storageError && intentState !== "unknown" && !pending && !reloading;
}
