import { Temporal } from "@js-temporal/polyfill";
import { api, recordPath } from "@/lib/api";
import type {
  ActionOutcome,
  CursorRecordPage,
  JsonSchema,
  RecordData,
  Schema,
} from "@/lib/types";
import {
  buildRequest,
  localToInstant,
  validStoredRequest,
} from "@/features/commands/schema-model";
import type { IntentScope } from "@/features/commands/intent";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";

export const intervalKinds = {
  work: "Работа",
  break: "Перерыв",
  absence: "Отсутствие",
  maintenance: "Обслуживание",
} as const;
export type IntervalDraft = {
  target: "employee" | "resource";
  employeeId: string;
  resourceId: string;
  kind: string;
  startsAt: string;
  endsAt: string;
  note: string;
};
export type IntervalContext = {
  userId: string;
  networkId: string;
  branchId: string;
  record?: RecordData;
  employeeId?: string;
  employeeWork?: boolean;
};
export const intervalScope = ({
  userId,
  networkId,
  branchId,
  record,
  employeeId,
  employeeWork,
}: IntervalContext): IntentScope => ({
  userId,
  networkId,
  code: `WF-04:work_interval:${branchId}:${record?.recordID ?? (employeeId ? `new:${employeeId}` : employeeWork ? "new:employee-work" : "new")}`,
});
export function intervalWorkflow(schema: Schema) {
  if (!schema.permissions.actions.includes("WF-04")) return undefined;
  const workflow = schema.workflows.find((item) => item.code === "WF-04");
  const mode = workflow?.inputSchema.properties?.mode;
  return mode?.const === "work_interval" ||
    mode?.enum?.includes("work_interval")
    ? workflow
    : undefined;
}
const localTime = (value: unknown, zone: string) =>
  Temporal.Instant.from(String(value))
    .toZonedDateTimeISO(zone)
    .toPlainDateTime()
    .toString();
export function intervalDraft(
  record: RecordData | undefined,
  zone: string,
): IntervalDraft {
  return {
    target: record?.resource_id ? "resource" : "employee",
    employeeId: String(record?.employee_id ?? ""),
    resourceId: String(record?.resource_id ?? ""),
    kind: String(record?.kind ?? "work"),
    startsAt: record ? localTime(record.starts_at, zone) : "",
    endsAt: record ? localTime(record.ends_at, zone) : "",
    note: String(record?.note ?? ""),
  };
}
export function requestDraft(
  request: Record<string, unknown>,
  zone: string,
): IntervalDraft {
  return intervalDraft(
    {
      ...request,
      recordID: "",
      module: "work_intervals",
      revision: 0,
      employee_id: request.employeeId,
      resource_id: request.resourceId,
      starts_at: request.startsAt,
      ends_at: request.endsAt,
    },
    zone,
  );
}
export function validIntervalRequest(
  request: Record<string, unknown>,
  context: IntervalContext,
  schema: JsonSchema,
) {
  const allowed = [
    "networkId",
    "mode",
    "branchId",
    "employeeId",
    "resourceId",
    "kind",
    "startsAt",
    "endsAt",
    "note",
    "intervalId",
    "expectedRevision",
  ];
  if (
    !validStoredRequest(schema, request) ||
    Object.keys(request).some((key) => !allowed.includes(key)) ||
    request.networkId !== context.networkId ||
    request.branchId !== context.branchId ||
    (context.record &&
      (context.record.network_id !== context.networkId ||
        context.record.branch_id !== context.branchId)) ||
    request.mode !== "work_interval" ||
    (context.employeeId !== undefined &&
      (request.employeeId !== context.employeeId ||
        request.resourceId !== undefined)) ||
    (context.employeeWork &&
      (typeof request.employeeId !== "string" ||
        !request.employeeId ||
        request.resourceId !== undefined ||
        request.kind !== "work")) ||
    !Number.isFinite(Date.parse(String(request.startsAt))) ||
    Date.parse(String(request.startsAt)) >= Date.parse(String(request.endsAt))
  )
    return false;
  if (!context.record)
    return (
      request.intervalId === undefined && request.expectedRevision === undefined
    );
  return (
    request.intervalId === context.record.recordID &&
    Number.isSafeInteger(request.expectedRevision) &&
    Number(request.expectedRevision) > 0 &&
    request.employeeId === (context.record.employee_id || undefined) &&
    request.resourceId === (context.record.resource_id || undefined)
  );
}
export function buildIntervalRequest(
  draft: IntervalDraft,
  context: IntervalContext,
  zone: string,
  schema: JsonSchema,
) {
  const record = context.record;
  const target = record
    ? {
        ...(record.employee_id
          ? { employeeId: record.employee_id }
          : { resourceId: record.resource_id }),
        intervalId: record.recordID,
        expectedRevision: record.revision,
      }
    : draft.target === "employee"
      ? { employeeId: draft.employeeId }
      : { resourceId: draft.resourceId };
  const result = buildRequest(
    schema,
    {
      networkId: context.networkId,
      branchId: context.branchId,
      mode: "work_interval",
      ...target,
      kind: draft.kind,
      startsAt: draft.startsAt,
      endsAt: draft.endsAt,
      note: draft.note,
    },
    zone,
    "WF-04",
  );
  if (
    Date.parse(String(result.request.startsAt)) >=
    Date.parse(String(result.request.endsAt))
  )
    result.errors.endsAt = "Окончание должно быть позже начала";
  if (
    !Object.keys(result.errors).length &&
    !validIntervalRequest(result.request, context, schema)
  )
    result.errors.form = "Не удалось проверить параметры интервала";
  return result;
}
export function confirmedInterval(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
) {
  const record = outcome.result?.interval as RecordData | undefined;
  if (
    !outcome.ok ||
    outcome.workflow !== "WF-04" ||
    !record ||
    record.module !== "work_intervals" ||
    !/^[1-9]\d*$/.test(record.recordID) ||
    record.network_id !== request.networkId ||
    record.branch_id !== request.branchId ||
    (record.employee_id || undefined) !== request.employeeId ||
    (record.resource_id || undefined) !== request.resourceId ||
    record.kind !== request.kind ||
    Date.parse(String(record.starts_at)) !==
      Date.parse(String(request.startsAt)) ||
    Date.parse(String(record.ends_at)) !== Date.parse(String(request.endsAt)) ||
    (record.note ?? "") !== (request.note ?? "") ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    (request.intervalId !== undefined &&
      (record.recordID !== request.intervalId ||
        record.revision !== Number(request.expectedRevision) + 1))
  )
    return null;
  return record;
}

export async function loadAssignments(
  networkId: string,
  branchId: string,
  read: (path: string) => Promise<CursorRecordPage> = api,
  options: { includeInactive?: boolean } = {},
) {
  const records: RecordData[] = [],
    ids = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = validateCursorRecordPage(
      await read(
        recordPath("employee_branches", networkId, {
          "filter.branch_id": branchId,
          ...(options.includeInactive ? {} : { "filter.active": "true" }),
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const row of page.records) {
      if (
        row.network_id !== networkId ||
        row.branch_id !== branchId ||
        ids.has(row.recordID)
      )
        throw new Error("Список назначений изменился. Обновите его.");
      ids.add(row.recordID);
      records.push(row);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Error("Не удалось прочитать назначения полностью");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return records;
}

/** Match backend's inclusive assignment dates and exclusive interval end. */
export function assignedEmployees(
  records: RecordData[],
  branchId: string,
  startsAt: string,
  endsAt: string,
  zone: string,
) {
  try {
    const start = Temporal.Instant.from(localToInstant(startsAt, zone));
    const end = Temporal.Instant.from(localToInstant(endsAt, zone));
    if (Temporal.Instant.compare(start, end) >= 0) return [];
    const first = start.toZonedDateTimeISO(zone).toPlainDate().toString();
    const last = end
      .subtract({ milliseconds: 1 })
      .toZonedDateTimeISO(zone)
      .toPlainDate()
      .toString();
    return [
      ...new Set(
        records
          .filter(
            (row) =>
              row.branch_id === branchId &&
              (row.active === true || row.active === "true") &&
              typeof row.valid_from === "string" &&
              row.valid_from <= first &&
              (!row.valid_to || String(row.valid_to) >= last),
          )
          .map((row) => String(row.employee_id)),
      ),
    ];
  } catch {
    return [];
  }
}
