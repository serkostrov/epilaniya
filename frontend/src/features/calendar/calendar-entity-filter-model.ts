import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { Temporal } from "@js-temporal/polyfill";
import { effectiveLegacyValues } from "./legacy-visit-correction";
import { visitReferenceId } from "./calendar-visit-model";

export type CalendarFilterOption = {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
};

export const legacyEmployeeOptionId = (name: string) => `legacy:${name}`;

/** Work intervals affect the visible working lanes; visits remain independent. */
export function calendarWorkingEmployeeIds(
  intervals: RecordData[],
  networkId: string,
  branchId: string,
  from: string,
  to: string,
): Set<string> {
  const periodStart = Date.parse(from);
  const periodEnd = Date.parse(to);
  return new Set(
    intervals
      .filter(
        (row) =>
          row.network_id === networkId &&
          row.branch_id === branchId &&
          row.kind === "work" &&
          typeof row.employee_id === "string" &&
          typeof row.starts_at === "string" &&
          typeof row.ends_at === "string" &&
          Date.parse(row.starts_at) < periodEnd &&
          Date.parse(row.ends_at) > periodStart,
      )
      .map((row) => String(row.employee_id)),
  );
}

export function calendarSlotInsideWork(
  intervals: RecordData[],
  networkId: string,
  branchId: string,
  employeeId: string,
  start: string,
): boolean {
  const slotStart = Date.parse(start);
  if (!Number.isFinite(slotStart)) return false;
  const relevant = intervals.filter(
    (row) =>
      row.network_id === networkId &&
      row.branch_id === branchId &&
      row.employee_id === employeeId,
  );
  return (
    relevant.some(
      (row) =>
        row.kind === "work" &&
        typeof row.starts_at === "string" &&
        typeof row.ends_at === "string" &&
        Date.parse(row.starts_at) <= slotStart &&
        Date.parse(row.ends_at) > slotStart,
    ) &&
    !relevant.some(
      (row) =>
        row.kind !== "work" &&
        typeof row.starts_at === "string" &&
        typeof row.ends_at === "string" &&
        Date.parse(row.starts_at) <= slotStart &&
        Date.parse(row.ends_at) > slotStart,
    )
  );
}

/** Missing assignment or end time can block new bookings on the local day. */
export function calendarHasIncompleteVisitOnDay(
  visits: RecordData[],
  states: RecordData[],
  branchId: string,
  day: string,
  timeZone: string,
): boolean {
  const localDay = Temporal.PlainDate.from(day);
  const from = localDay.toZonedDateTime(timeZone).toInstant().epochMilliseconds;
  const to = localDay
    .add({ days: 1 })
    .toZonedDateTime(timeZone)
    .toInstant().epochMilliseconds;
  const occupying = new Map(
    states.map((state) => [
      state.recordID,
      state.occupies_slot === true || state.occupies_slot === "true",
    ]),
  );
  return visits.some((visit) => {
    if (visit.branch_id !== branchId || (visit.employee_id && visit.ends_at))
      return false;
    const state = occupying.get(String(visit.state_id));
    if (state === false) return false;
    try {
      if (visit.ends_at) {
        return (
          Date.parse(String(visit.starts_at)) < to &&
          Date.parse(String(visit.ends_at)) > from
        );
      }
      return (
        Temporal.Instant.from(String(visit.starts_at))
          .toZonedDateTimeISO(timeZone)
          .toPlainDate()
          .toString() === day
      );
    } catch {
      return true;
    }
  });
}

/** Keep the quick-add affordance aligned with the server's incomplete-visit guard. */
export function calendarIncompleteVisitBlocksSlot(
  visits: RecordData[],
  states: RecordData[],
  branchId: string,
  employeeId: string,
  start: string,
  timeZone: string,
): boolean {
  const occupying = new Map(
    states.map((state) => [
      state.recordID,
      state.occupies_slot === true || state.occupies_slot === "true",
    ]),
  );
  const startTime = Date.parse(start);
  if (!Number.isFinite(startTime)) return true;
  const day = Temporal.Instant.from(start)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .toString();
  return visits.some((visit) => {
    if (visit.branch_id !== branchId || (visit.employee_id && visit.ends_at))
      return false;
    if (visitReferenceId(visit.employee_id) !== employeeId) return false;
    if (occupying.get(String(visit.state_id)) !== true) return false;
    try {
      if (visit.ends_at)
        return (
          Date.parse(String(visit.starts_at)) <= startTime &&
          Date.parse(String(visit.ends_at)) > startTime
        );
      return (
        Temporal.Instant.from(String(visit.starts_at))
          .toZonedDateTimeISO(timeZone)
          .toPlainDate()
          .toString() === day
      );
    } catch {
      return true;
    }
  });
}

export function calendarLegacyEmployeeFilterOptions(
  records: RecordData[],
  canonicalEmployeeIds: ReadonlySet<string> = new Set(),
): CalendarFilterOption[] {
  return [
    ...new Set(
      records
        .filter((record) => {
          const id = visitReferenceId(record.employee_candidate_id);
          return !id || !canonicalEmployeeIds.has(id);
        })
        .map((record) => effectiveLegacyValues(record).employeeName.trim())
        .filter(Boolean),
    ),
  ]
    .map((name) => ({
      id: legacyEmployeeOptionId(name),
      name,
      groupId: "legacy",
      groupName: "Из записей YCLIENTS",
    }))
    .sort(sortOptions);
}

export function filterCalendarLegacyVisits(
  records: RecordData[],
  employeeName: string,
  employeeId = "",
): RecordData[] {
  if (employeeId)
    return records.filter(
      (record) => visitReferenceId(record.employee_candidate_id) === employeeId,
    );
  return employeeName
    ? records.filter(
        (record) =>
          effectiveLegacyValues(record).employeeName.trim() === employeeName,
      )
    : records;
}

/** Add proven source-linked points that a business employee_id query cannot return. */
export function calendarVisitsWithSourceEmployee(
  filtered: RecordData[],
  allVisits: RecordData[],
  sourceEmployeeCandidates: ReadonlyMap<string, string>,
  employeeId: string,
): RecordData[] {
  if (!employeeId) return filtered;
  const records = new Map(filtered.map((record) => [record.recordID, record]));
  for (const visit of allVisits) {
    if (
      visit.ends_at == null &&
      !visitReferenceId(visit.employee_id) &&
      sourceEmployeeCandidates.get(visit.recordID) === employeeId &&
      !records.has(visit.recordID)
    )
      records.set(visit.recordID, visit);
  }
  return [...records.values()].sort(
    (a, b) =>
      String(a.starts_at).localeCompare(String(b.starts_at)) ||
      a.recordID.localeCompare(b.recordID),
  );
}

/** Render the ordinary visit once it has a visible employee, while retaining its source row for audit. */
export function calendarArchiveWithoutLinkedEmployee(
  archive: RecordData[],
  visits: RecordData[],
  visibleEmployeeIds: ReadonlySet<string>,
  sourceEmployeeCandidates: ReadonlyMap<string, string> = new Map(),
): RecordData[] {
  const representedSources = new Set(
    visits.flatMap((visit) => {
      const employeeId =
        visitReferenceId(visit.employee_id) ??
        (visit.ends_at == null
          ? sourceEmployeeCandidates.get(visit.recordID)
          : undefined);
      const sourceId = visitReferenceId(visit.source_legacy_visit_id);
      return employeeId && sourceId && visibleEmployeeIds.has(employeeId)
        ? [sourceId]
        : [];
    }),
  );
  return archive.filter((source) => !representedSources.has(source.recordID));
}

const active = (value: unknown) => value === true || value === "true";
const sortOptions = (a: CalendarFilterOption, b: CalendarFilterOption) =>
  a.groupName.localeCompare(b.groupName, "ru") ||
  a.name.localeCompare(b.name, "ru");

export function calendarEmployeeFilterOptions({
  networkId,
  branchId,
  fromDay,
  toDay,
  employees,
  assignments,
  positions,
  visits = [],
  archive = [],
}: {
  networkId: string;
  branchId: string;
  fromDay: string;
  toDay: string;
  employees: RecordData[];
  assignments: RecordData[];
  positions: RecordData[];
  visits?: RecordData[];
  archive?: RecordData[];
}): CalendarFilterOption[] {
  const positionNames = new Map(
    positions
      .filter((row) => row.network_id === networkId)
      .map((row) => [row.recordID, recordLabel(row)]),
  );
  const assignedIds = new Set(
    assignments
      .filter(
        (row) =>
          row.network_id === networkId &&
          row.branch_id === branchId &&
          active(row.active) &&
          active(row.can_receive_visits) &&
          typeof row.valid_from === "string" &&
          row.valid_from <= toDay &&
          (!row.valid_to || String(row.valid_to) >= fromDay),
      )
      .map((row) => String(row.employee_id)),
  );
  const visitEmployees = new Map<string, string>();
  for (const visit of visits) {
    if (visit.network_id !== networkId || visit.branch_id !== branchId)
      continue;
    const id = visitReferenceId(visit.employee_id);
    if (!id) continue;
    const name =
      typeof visit.employee_name_snapshot === "string"
        ? visit.employee_name_snapshot.trim()
        : "";
    visitEmployees.set(id, name || visitEmployees.get(id) || "");
  }
  const employeeById = new Map(
    employees
      .filter((row) => row.network_id === networkId)
      .map((row) => [row.recordID, row]),
  );
  const archiveEmployeeIds = new Set(
    archive
      .filter(
        (row) => row.network_id === networkId && row.branch_id === branchId,
      )
      .flatMap((row) => {
        const id = visitReferenceId(row.employee_candidate_id);
        return id && employeeById.has(id) ? [id] : [];
      }),
  );
  return [
    ...new Set([
      ...assignedIds,
      ...visitEmployees.keys(),
      ...archiveEmployeeIds,
    ]),
  ]
    .flatMap((id) => {
      const row = employeeById.get(id);
      if (!row) {
        if (!visitEmployees.has(id)) return [];
        return [
          {
            id,
            name: visitEmployees.get(id) || `Сотрудник #${id}`,
            groupId: "visits",
            groupName: "Из записей",
          },
        ];
      }
      if (
        row.status !== "active" &&
        !visitEmployees.has(id) &&
        !archiveEmployeeIds.has(id)
      )
        return [];
      const groupId = String(row.position_id ?? "");
      return [
        {
          id,
          name: recordLabel(row),
          groupId,
          groupName: groupId
            ? (positionNames.get(groupId) ?? "Должность")
            : "Без должности",
        },
      ];
    })
    .sort(sortOptions);
}

export function calendarResourceFilterOptions({
  networkId,
  branchId,
  resources,
  types,
}: {
  networkId: string;
  branchId: string;
  resources: RecordData[];
  types: RecordData[];
}): CalendarFilterOption[] {
  const typeNames = new Map(
    types
      .filter((row) => row.network_id === networkId)
      .map((row) => [row.recordID, recordLabel(row)]),
  );
  return resources
    .filter(
      (row) =>
        row.network_id === networkId &&
        row.branch_id === branchId &&
        active(row.active),
    )
    .map((row) => {
      const groupId = String(row.type_id ?? "");
      return {
        id: row.recordID,
        name: recordLabel(row),
        groupId,
        groupName: groupId
          ? (typeNames.get(groupId) ?? "Тип ресурса")
          : "Без типа",
      };
    })
    .sort(sortOptions);
}
