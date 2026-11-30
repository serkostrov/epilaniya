import { api, ApiError } from "@/lib/api";
import type { RecordData, Schema } from "@/lib/types";

export type CalendarSourceRequest = {
  userId: string;
  networkId: string;
  branchId: string;
  from: string;
  to: string;
  timeZone: string;
  enabled: boolean;
  visits: RecordData[];
  schema: Schema;
};
export type CalendarSourceSnapshot = { scope: string; records: RecordData[] };
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/u.test(value);

export function calendarSourceVisits(request: CalendarSourceRequest) {
  if (!request.enabled) return [];
  return request.visits.filter(
    (visit) =>
      visit.network_id === request.networkId &&
      visit.branch_id === request.branchId &&
      visit.origin === "import" &&
      (visit.employee_id == null || visit.employee_id === "") &&
      visit.ends_at == null &&
      id(visit.recordID) &&
      id(visit.source_legacy_visit_id),
  );
}

export function calendarSourceScope(request: CalendarSourceRequest) {
  return JSON.stringify([
    request.userId,
    request.networkId,
    request.branchId,
    request.from,
    request.to,
    request.timeZone,
    request.enabled,
    calendarSourceVisits(request)
      .map((visit) => [
        visit.recordID,
        visit.revision,
        visit.network_id,
        visit.branch_id,
        visit.origin,
        visit.employee_id,
        visit.starts_at,
        visit.ends_at,
        visit.source_legacy_visit_id,
        visit.source_key,
        visit.source_file_sha256,
        visit.source_content_hash,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    request.schema.actor,
    request.schema.permissions,
    request.schema.modules.map((module) => module.handle).sort(),
  ]);
}

export function calendarSourcesForScope(
  snapshot: CalendarSourceSnapshot | undefined,
  request: CalendarSourceRequest,
) {
  return snapshot?.scope === calendarSourceScope(request)
    ? snapshot
    : undefined;
}

/** Linked source rows are deliberately absent from LIST, even LIST with ids. */
export async function loadCalendarSources(
  request: CalendarSourceRequest,
  read: (path: string) => Promise<RecordData> = api<RecordData>,
): Promise<CalendarSourceSnapshot> {
  if (
    !request.userId ||
    !id(request.networkId) ||
    !id(request.branchId) ||
    request.schema.actor.networkId !== request.networkId ||
    !request.from ||
    !request.to ||
    request.from >= request.to ||
    !request.timeZone
  )
    throw new Error("Некорректная область загрузки исходных записей.");
  const scope = calendarSourceScope(request);
  const readable =
    request.enabled &&
    request.schema.modules.some((module) => module.handle === "legacy_visits") &&
    request.schema.permissions.readableModules?.includes("legacy_visits");
  if (!readable) return { scope, records: [] };
  const ids = [
    ...new Set(
      calendarSourceVisits(request).map((visit) =>
        String(visit.source_legacy_visit_id),
      ),
    ),
  ].sort();
  const records: (RecordData | undefined)[] = new Array(ids.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (next < ids.length) {
        const index = next++;
        const sourceId = ids[index];
        let record: RecordData;
        try {
          record = await read(
            `/v1/records/legacy_visits/${sourceId}?${new URLSearchParams({ networkId: request.networkId })}`,
          );
        } catch (error) {
          if (
            error instanceof ApiError &&
            (error.status === 403 || error.status === 404)
          )
            continue;
          throw error;
        }
        if (
          !record ||
          record.module !== "legacy_visits" ||
          record.recordID !== sourceId ||
          record.network_id !== request.networkId ||
          record.branch_id !== request.branchId
        )
          throw new Error("Исходная запись вне выбранной области календаря.");
        records[index] = record;
      }
    }),
  );
  return {
    scope,
    records: records.filter((record): record is RecordData => Boolean(record)),
  };
}
