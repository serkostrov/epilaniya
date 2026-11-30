import { Temporal } from "@js-temporal/polyfill";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import type { CalendarAppointment, CalendarPointVisit } from "./calendar-board";
import { visitAttendanceStatus } from "@/features/visits/visit-status";

export const visitReferenceId = (value: unknown) =>
  typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : undefined;

export function calendarClientIds(records: RecordData[]) {
  return [
    ...new Set(
      records.flatMap((record) => {
        const id = visitReferenceId(record.client_id);
        return id ? [id] : [];
      }),
    ),
  ];
}

export function calendarEmployeeIds(records: RecordData[]) {
  return [
    ...new Set(
      records.flatMap((record) => {
        const id = visitReferenceId(record.employee_id);
        return id ? [id] : [];
      }),
    ),
  ];
}

/** Snapshots describe an unresolved reference; a resolved link owns its label. */
export function visitPersonLabel(
  record: RecordData,
  kind: "client" | "employee",
  label?: string,
) {
  if (visitReferenceId(record[`${kind}_id`]))
    return label?.trim() || (kind === "client" ? "Клиент" : "Сотрудник");
  const snapshot = record[`${kind}_name_snapshot`];
  return typeof snapshot === "string" && snapshot.trim()
    ? snapshot.trim()
    : kind === "client"
      ? "Клиент не указан"
      : "Сотрудник не указан";
}

/** The calendar projection only contains names from accessible visit services. */
export function calendarVisitServiceSummary(record: RecordData) {
  if (!Array.isArray(record.service_names)) return "";
  return [
    ...new Set(
      record.service_names.flatMap((value) =>
        typeof value === "string" && value.trim() ? [value.trim()] : [],
      ),
    ),
  ].join(" · ");
}

export function calendarVisitEntries(
  records: RecordData[],
  clients: Record<string, string>,
  employees: RecordData[],
  states: RecordData[],
  zone: string,
  onClick: (id: string) => void,
  clientPhones: Record<string, string> = {},
  sourceEmployeeCandidates: ReadonlyMap<string, string> = new Map(),
) {
  const appointments: (CalendarAppointment & { branchId: string })[] = [];
  const pointVisits: CalendarPointVisit[] = [];
  for (const record of records) {
    const employeeId = visitReferenceId(record.employee_id);
    const employee = employees.find((item) => item.recordID === employeeId);
    const clientId = visitReferenceId(record.client_id);
    const title = visitPersonLabel(
      record,
      "client",
      clientId ? clients[clientId] : undefined,
    );
    const clientPhone = clientId ? clientPhones[clientId] : undefined;
    const employeeName = visitPersonLabel(
      record,
      "employee",
      employee ? recordLabel(employee) : undefined,
    );
    const state = states.find((item) => item.recordID === record.state_id);
    const attendance = visitAttendanceStatus(state?.code);
    const status = attendance?.label ?? (state ? recordLabel(state) : "Запись");
    const tone = attendance?.tone ?? "neutral";
    const service = calendarVisitServiceSummary(record);
    if (record.ends_at == null) {
      pointVisits.push({
        id: record.recordID,
        startsAtLocal: Temporal.Instant.from(String(record.starts_at))
          .toZonedDateTimeISO(zone)
          .toPlainDateTime()
          .toString(),
        employeeId,
        ...(record.origin === "import" && !employeeId
          ? {
              employeeCandidateId:
                sourceEmployeeCandidates.get(record.recordID) ?? null,
            }
          : {}),
        employeeName,
        title,
        clientPhone,
        service,
        status,
        tone,
        onClick: () => onClick(record.recordID),
      });
    } else {
      appointments.push({
        id: record.recordID,
        branchId: String(record.branch_id),
        title,
        subtitle: service || undefined,
        clientPhone,
        startsAt: String(record.starts_at),
        endsAt: String(record.ends_at),
        employeeId,
        resourceId: visitReferenceId(record.resource_id),
        statusLabel: status,
        tone,
      });
    }
  }
  return { appointments, pointVisits };
}
