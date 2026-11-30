import type {
  ActionOutcome,
  JsonSchema,
  RecordData,
  Schema,
} from "@/lib/types";
import type { IntentScope } from "@/features/commands/intent";
import {
  instantToLocal,
  localToInstant,
  validStoredRequest,
} from "@/features/commands/schema-model";
import { visitReferenceId } from "@/features/calendar/calendar-visit-model";
import { canReadVisitLeads, strictLeadId } from "./lead-model";
import {
  canReadVisitCategories,
  sameVisitCategories,
  visitCategoryIds,
} from "./category-model";
import type { Draft } from "@/features/commands/schema-model";
import {
  editItemsRequest,
  matchesEditItems,
  sameVisitEditItems,
  validEditItems,
} from "./edit-items-model";

export function needsSourceVisitCorrection(record: RecordData) {
  return Boolean(
    visitReferenceId(record.source_legacy_visit_id) &&
      (!visitReferenceId(record.client_id) ||
        !visitReferenceId(record.employee_id) ||
        !record.ends_at),
  );
}

export type VisitEditContext = {
  userId: string;
  networkId: string;
  branchId: string;
  record: RecordData;
  items?: RecordData[];
};
export type VisitEditDraft = {
  clientId: string;
  employeeId: string;
  startsAt: string;
  endsAt: string;
  stateId: string;
  note: string;
  reason: string;
  categoryIds: string[];
  leadId: string;
  items?: Draft[];
};
export function changeVisitEditDraft(
  draft: VisitEditDraft,
  record: RecordData,
  name: keyof VisitEditDraft,
  value: string,
) {
  return {
    ...draft,
    [name]: value,
    ...(name === "clientId" && value !== draft.clientId && !record.lead_id
      ? { leadId: "" }
      : {}),
  };
}
export const visitEditScope = (context: VisitEditContext): IntentScope => ({
  userId: context.userId,
  networkId: context.networkId,
  code: `WF-05:edit:${context.branchId}:${context.record.recordID}`,
});
export function visitEditWorkflow(schema: Schema) {
  if (!schema.permissions.actions.includes("WF-05")) return undefined;
  const workflow = schema.workflows.find((item) => item.code === "WF-05");
  const mode = workflow?.inputSchema.properties?.mode;
  return workflow && (mode?.const === "edit" || mode?.enum?.includes("edit"))
    ? workflow
    : undefined;
}
export function canEditVisitCategories(schema: Schema) {
  return (
    canReadVisitCategories(schema) &&
    Boolean(
      visitEditWorkflow(schema)?.inputSchema.properties?.patch?.properties
        ?.categoryIds,
    )
  );
}
export function canEditVisitLead(schema: Schema) {
  return (
    canReadVisitLeads(schema) &&
    Boolean(
      visitEditWorkflow(schema)?.inputSchema.properties?.patch?.properties
        ?.leadId,
    )
  );
}
export function visitEditDraft(
  record: RecordData,
  zone: string,
): VisitEditDraft {
  return {
    clientId: visitReferenceId(record.client_id) ?? "",
    employeeId: visitReferenceId(record.employee_id) ?? "",
    startsAt: instantToLocal(String(record.starts_at), zone),
    endsAt:
      record.ends_at == null
        ? ""
        : instantToLocal(String(record.ends_at), zone),
    stateId: visitReferenceId(record.state_id) ?? "",
    note: String(record.note ?? ""),
    reason: "Редактирование записи",
    categoryIds: visitCategoryIds(record.category_ids),
    leadId: strictLeadId(record.lead_id) ? record.lead_id : "",
  };
}
export const visitPatchFields = {
  clientId: "client_id",
  employeeId: "employee_id",
  startsAt: "starts_at",
  endsAt: "ends_at",
  stateId: "state_id",
  note: "note",
  categoryIds: "category_ids",
  leadId: "lead_id",
} as const;
export function editRequestDraft(
  request: Record<string, unknown>,
  record: RecordData,
  zone: string,
) {
  const next = { ...record },
    patch = request.patch as Record<string, unknown>;
  for (const [name, field] of Object.entries(visitPatchFields))
    if (Object.hasOwn(patch, name)) next[field] = patch[name];
  return {
    ...visitEditDraft(next, zone),
    reason: String(request.reason ?? ""),
    ...(Array.isArray(request.items)
      ? { items: structuredClone(request.items) as Draft[] }
      : {}),
  };
}
export function validVisitEditRequest(
  request: Record<string, unknown>,
  context: VisitEditContext,
  schema: JsonSchema,
) {
  if (
    !validStoredRequest(schema, request) ||
    Object.keys(request).some(
      (key) =>
        ![
          "networkId",
          "mode",
          "visitId",
          "expectedRevision",
          "reason",
          "patch",
          "items",
        ].includes(key),
    ) ||
    request.networkId !== context.networkId ||
    request.visitId !== context.record.recordID ||
    request.mode !== "edit" ||
    context.record.module !== "visits" ||
    context.record.network_id !== context.networkId ||
    context.record.branch_id !== context.branchId ||
    !Number.isSafeInteger(request.expectedRevision) ||
    Number(request.expectedRevision) < 1 ||
    typeof request.reason !== "string" ||
    !request.reason.trim()
  )
    return false;
  const patch = request.patch;
  if (
    !patch ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    (!Object.keys(patch).length && !validEditItems(request.items))
  )
    return false;
  if (Object.hasOwn(request, "items") && !validEditItems(request.items))
    return false;
  for (const [name, value] of Object.entries(patch)) {
    if (!Object.hasOwn(visitPatchFields, name)) return false;
    if (
      ["clientId", "employeeId"].includes(name) &&
      value !== null &&
      !visitReferenceId(value)
    )
      return false;
    if (
      name === "stateId" &&
      (!context.record.source_legacy_visit_id || !visitReferenceId(value))
    )
      return false;
    if (
      ["startsAt", "endsAt"].includes(name) &&
      !(name === "endsAt" && value === null) &&
      (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    )
      return false;
    if (name === "note" && typeof value !== "string") return false;
    if (
      name === "leadId" &&
      (!strictLeadId(value) ||
        (context.record.lead_id && value !== context.record.lead_id) ||
        !strictLeadId(
          Object.hasOwn(patch, "clientId")
            ? (patch as Record<string, unknown>).clientId
            : context.record.client_id,
        ))
    )
      return false;
    if (name === "categoryIds") {
      if (!Array.isArray(value)) return false;
      try {
        visitCategoryIds(value);
      } catch {
        return false;
      }
    }
  }
  return true;
}
export function buildVisitEditRequest(
  draft: VisitEditDraft,
  context: VisitEditContext,
  zone: string,
  schema: JsonSchema,
) {
  const errors: Record<string, string> = {},
    patch: Record<string, unknown> = {};
  const baseline = visitEditDraft(context.record, zone);
  const items =
    draft.items &&
    context.items &&
    !sameVisitEditItems(draft.items, context.items)
      ? editItemsRequest(
          draft.items.map((item) => ({
            ...item,
            ...(context.record.resource_id && !item.resourceId
              ? { resourceId: context.record.resource_id }
              : {}),
          })),
        )
      : undefined;
  if (items && !validEditItems(items))
    errors.items = "Проверьте услуги и количество";
  for (const name of Object.keys(
    visitPatchFields,
  ) as (keyof typeof visitPatchFields)[]) {
    if (
      name === "categoryIds"
        ? sameVisitCategories(draft[name], baseline[name])
        : draft[name] === baseline[name]
    )
      continue;
    try {
      if (name === "categoryIds") patch[name] = visitCategoryIds(draft[name]);
      else if (name === "startsAt" || name === "endsAt")
        patch[name] =
          name === "endsAt" && !draft[name]
            ? null
            : localToInstant(draft[name], zone);
      else if (name === "clientId" || name === "employeeId")
        patch[name] = draft[name] || null;
      else patch[name] = draft[name];
    } catch (failure) {
      errors[name] =
        failure instanceof Error ? failure.message : "Проверьте время";
    }
  }
  const start = patch.startsAt ?? context.record.starts_at;
  if (Object.hasOwn(patch, "leadId")) {
    if (!strictLeadId(patch.leadId)) errors.leadId = "Выберите сделку";
    if (!strictLeadId(draft.clientId)) errors.clientId = "Выберите клиента";
    if (context.record.lead_id && patch.leadId !== context.record.lead_id)
      errors.leadId = "Связь со сделкой уже установлена";
  }
  const metadataOnly =
    !items &&
    Object.keys(patch).length === 1 &&
    (Object.hasOwn(patch, "categoryIds") || Object.hasOwn(patch, "note"));
  const end = Object.hasOwn(patch, "endsAt")
    ? patch.endsAt
    : context.record.ends_at;
  if (!metadataOnly && end != null) {
    const duration =
      (Date.parse(String(end)) - Date.parse(String(start))) / 60000;
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 1440)
      errors.endsAt =
        "Окончание должно быть позже начала; длительность — целое число минут до 24 часов";
  }
  if (!metadataOnly && !needsSourceVisitCorrection(context.record)) {
    if (Object.hasOwn(patch, "stateId"))
      errors.stateId = "Измените статус через действия записи";
    if (!draft.clientId) errors.clientId = "Выберите клиента";
    if (!draft.employeeId) errors.employeeId = "Выберите сотрудника";
    if (!draft.endsAt) errors.endsAt = "Укажите окончание записи";
  }
  const reason = draft.reason.trim() || "Редактирование записи";
  if (reason.length > 1000)
    errors.reason = "Причина должна быть не длиннее 1000 символов";
  if (!Object.keys(patch).length && !items && !Object.keys(errors).length)
    errors.form = "Измените хотя бы одно поле";
  const request = {
    networkId: context.networkId,
    mode: "edit",
    visitId: context.record.recordID,
    expectedRevision: context.record.revision,
    reason,
    patch,
    ...(items ? { items } : {}),
  };
  if (
    !Object.keys(errors).length &&
    !validVisitEditRequest(request, context, schema)
  )
    errors.form = "Не удалось проверить параметры записи";
  return { request, errors };
}
export function matchesVisitEdit(
  record: RecordData | undefined,
  request: Record<string, unknown>,
  branchId: string,
  exactRevision = true,
) {
  if (
    !record ||
    record.module !== "visits" ||
    record.recordID !== request.visitId ||
    record.network_id !== request.networkId ||
    record.branch_id !== branchId ||
    !Number.isSafeInteger(record.revision) ||
    (exactRevision
      ? record.revision !== Number(request.expectedRevision) + 1
      : record.revision < Number(request.expectedRevision) + 1)
  )
    return false;
  return Object.entries(request.patch as Record<string, unknown>).every(
    ([name, value]) => {
      const actual =
        record[visitPatchFields[name as keyof typeof visitPatchFields]];
      if (name === "startsAt" || name === "endsAt")
        return value === null
          ? actual == null
          : Date.parse(String(actual)) === Date.parse(String(value));
      if (name === "note") return (actual ?? "") === value;
      if (name === "categoryIds") return sameVisitCategories(actual, value);
      return (actual ?? null) === value;
    },
  );
}
export function confirmedVisitEdit(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
  branchId: string,
) {
  const record = outcome.result?.visit as RecordData | undefined;
  return outcome.ok &&
    outcome.workflow === "WF-05" &&
    matchesVisitEdit(record, request, branchId) &&
    (!Object.hasOwn(request, "items") ||
      matchesEditItems(outcome.result?.items, request))
    ? record
    : undefined;
}
