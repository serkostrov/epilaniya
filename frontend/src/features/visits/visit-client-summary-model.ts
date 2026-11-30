import { api, recordPath } from "@/lib/api";
import { minorToDecimal } from "@/lib/format";
import { legacyDisplayClientId } from "@/features/calendar/legacy-visit-presentation";
import type {
  CursorRecordPage,
  RecordData,
  RecordPage,
  Schema,
} from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import {
  visitReferenceId,
  visitPersonLabel,
} from "@/features/calendar/calendar-visit-model";

export type ClientSummaryContext = {
  userId: string;
  networkId: string;
  branchId: string;
  clientId: string;
  schema: Schema;
  allowedBranchIds?: string[];
};
export type ScopedSummary<T> = { scope: string; value: T };

export function canReadClientSummaryModule(schema: Schema, module: string) {
  return (
    schema.modules.some((item) => item.handle === module) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(module))
  );
}

export function clientSummaryScope(context: ClientSummaryContext) {
  return JSON.stringify([
    context.userId,
    context.networkId,
    context.branchId,
    context.clientId,
    context.allowedBranchIds ? [...context.allowedBranchIds].sort() : null,
    context.schema.actor,
    context.schema.permissions,
    context.schema.modules.map((module) => module.handle).sort(),
  ]);
}

export function scopedSummaryValue<T>(
  data: ScopedSummary<T> | undefined,
  scope: string,
) {
  return data?.scope === scope ? data.value : undefined;
}

export function summaryClientId(
  visit: RecordData,
  context: Omit<ClientSummaryContext, "clientId">,
) {
  if (!summaryVisitInContext(visit, context)) return "";
  return visit.module === "legacy_visits"
    ? legacyDisplayClientId(visit)
    : visitReferenceId(visit.client_id) ?? "";
}

export function summaryVisitInContext(
  visit: RecordData,
  context: Omit<ClientSummaryContext, "clientId">,
) {
  return !(
    !["visits", "legacy_visits"].includes(visit.module) ||
    visit.network_id !== context.networkId ||
    context.schema.actor.networkId !== context.networkId ||
    typeof visit.branch_id !== "string" ||
    (context.branchId && visit.branch_id !== context.branchId) ||
    (context.allowedBranchIds
      ? !context.allowedBranchIds.includes(visit.branch_id)
      : !context.schema.actor.superuser &&
        !context.schema.actor.branches.includes(visit.branch_id))
  );
}

export type SummaryClientResolution = {
  kind: "linked" | "confirmed-source" | "unlinked";
  clientId?: string;
  snapshot: string;
};

export function summaryResolutionScope(
  visit: RecordData,
  context: Omit<ClientSummaryContext, "clientId">,
) {
  return JSON.stringify([
    clientSummaryScope({
      ...context,
      clientId: summaryClientId(visit, context),
    }),
    visit.recordID,
    visit.revision,
    visit.branch_id,
    visit.source_legacy_visit_id,
    visit.client_id,
    visit.module,
    visit.effective_client_id,
  ]);
}

/** Source identity confirms a separate client context; it never changes the visit. */
export async function resolveSummaryClient(
  visit: RecordData,
  context: Omit<ClientSummaryContext, "clientId">,
  read = api<RecordData>,
): Promise<SummaryClientResolution> {
  if (!summaryVisitInContext(visit, context))
    throw new Error("Запись недоступна в выбранном контексте.");
  const clientId = summaryClientId(visit, context);
  const snapshot = visitPersonLabel(visit, "client");
  if (clientId) return { kind: "linked", clientId, snapshot };
  // Invalid nonempty references do not permit recovery via a different identity.
  if (visit.client_id != null && visit.client_id !== "")
    throw new Error("Не удалось подтвердить связь с клиентом.");
  const sourceId = visitReferenceId(visit.source_legacy_visit_id);
  if (
    !sourceId ||
    !canReadClientSummaryModule(context.schema, "legacy_visits") ||
    !canReadClientSummaryModule(context.schema, "clients")
  )
    return { kind: "unlinked", snapshot };
  const source = await read(
    `/v1/records/legacy_visits/${sourceId}?${new URLSearchParams({ networkId: context.networkId })}`,
  );
  if (
    source.module !== "legacy_visits" ||
    source.recordID !== sourceId ||
    source.network_id !== context.networkId ||
    source.branch_id !== visit.branch_id ||
    source.visit_id !== visit.recordID ||
    !Number.isSafeInteger(source.revision) ||
    source.revision < 1
  )
    throw new Error(
      "Исходная запись не соответствует выбранному визиту. Повторите загрузку.",
    );
  for (const value of [source.effective_client_id, source.client_candidate_id])
    if (value != null && value !== "" && !visitReferenceId(value))
      throw new Error("Не удалось подтвердить исходного клиента.");
  const confirmedId =
    visitReferenceId(source.effective_client_id) ??
    visitReferenceId(source.client_candidate_id);
  return confirmedId
    ? { kind: "confirmed-source", clientId: confirmedId, snapshot }
    : { kind: "unlinked", snapshot };
}

export function validateSummaryRecord(
  record: RecordData,
  module: string,
  networkId: string,
  clientId: string,
) {
  if (
    !record ||
    record.module !== module ||
    record.network_id !== networkId ||
    typeof record.recordID !== "string" ||
    !/^[1-9]\d*$/.test(record.recordID) ||
    (module === "clients"
      ? record.recordID !== clientId
      : record.client_id !== clientId)
  )
    throw new Error(
      "Данные клиента не соответствуют выбранной записи. Повторите загрузку.",
    );
  return record;
}

export async function loadSummaryClient(
  networkId: string,
  clientId: string,
  read = api<RecordData>,
) {
  const path = `/v1/records/clients/${encodeURIComponent(clientId)}?${new URLSearchParams({ networkId })}`;
  return validateSummaryRecord(
    await read(path),
    "clients",
    networkId,
    clientId,
  );
}

// The client page's all-pages loader is private. Reuse its cursor validator and
// keep the same completeness guarantees without changing the client page.
export async function loadSummaryContacts(
  networkId: string,
  clientId: string,
  read = api<CursorRecordPage>,
) {
  const records: RecordData[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await read(
        recordPath("client_contacts", networkId, {
          "filter.client_id": clientId,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      validateSummaryRecord(record, "client_contacts", networkId, clientId);
      if (ids.has(record.recordID))
        throw new Error(
          "Контакты изменились во время загрузки. Повторите загрузку.",
        );
      ids.add(record.recordID);
      records.push(record);
    }
    if (records.length > 5000)
      throw new Error("Слишком много контактов для карточки клиента.");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error(
        "Не удалось полностью прочитать контакты. Повторите загрузку.",
      );
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function loadSummaryMetrics(
  networkId: string,
  clientId: string,
  read = api<RecordPage>,
) {
  const page = await read(
    recordPath("client_metrics", networkId, {
      "filter.client_id": clientId,
      limit: 2,
    }),
  );
  if (
    !Array.isArray(page.records) ||
    !Number.isInteger(page.total) ||
    page.total < 0 ||
    page.total > 1 ||
    page.total !== page.records.length
  )
    throw new Error(
      "Не удалось прочитать показатели клиента. Повторите загрузку.",
    );
  return (
    page.records.map((record) =>
      validateSummaryRecord(record, "client_metrics", networkId, clientId),
    )[0] ?? null
  );
}

const isTrue = (value: unknown) =>
  value === true || value === 1 || value === "true" || value === "1";
export const summaryText = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

export type SummaryContact = { recordID: string; value: string; label: string };
export function summaryContacts(
  records: RecordData[],
  networkId: string,
  clientId: string,
) {
  const phones: SummaryContact[] = [];
  const emails: SummaryContact[] = [];
  const seen = new Set<string>();
  const sorted = [...records].sort((a, b) => {
    const primary = Number(isTrue(b.is_primary)) - Number(isTrue(a.is_primary));
    const time = (record: RecordData) =>
      Date.parse(record.updatedAt ?? record.createdAt ?? "") || 0;
    return primary || time(b) - time(a) || a.recordID.localeCompare(b.recordID);
  });
  for (const record of sorted) {
    validateSummaryRecord(record, "client_contacts", networkId, clientId);
    if (!isTrue(record.active)) continue;
    const normalized = summaryText(record.normalized_value);
    const value =
      record.kind === "email" ? normalized.toLowerCase() : normalized;
    if (
      (record.kind === "phone" && !/^\+[1-9]\d{7,14}$/.test(value)) ||
      (record.kind === "email" && !/^[^\s@?&#]+@[^\s@?&#]+$/.test(value)) ||
      !["phone", "email"].includes(String(record.kind))
    )
      continue;
    const key = `${record.kind}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const contact = {
      recordID: record.recordID,
      value,
      label: summaryText(record.raw_value) || value,
    };
    (record.kind === "phone" ? phones : emails).push(contact);
  }
  return { phones, emails };
}

export function summaryCount(value: unknown) {
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isSafeInteger(value)
        ? String(value)
        : "";
  return /^\d+$/.test(text) ? text : "—";
}

export function summaryLoyaltyPoints(value: unknown) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "—";
  return minorToDecimal(value).replace(".", ",") || "—";
}
