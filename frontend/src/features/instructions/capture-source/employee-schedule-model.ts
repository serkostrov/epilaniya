import { Temporal } from "@js-temporal/polyfill";
import type { ActionOutcome, RecordData } from "@/lib/types";

export type ScheduleContext = {
  userId: string;
  networkId: string;
  branchId: string;
  employeeId: string;
  timeZone: string;
};
export type ScheduleKind = "work" | "break" | "absence" | "maintenance";
export type ScheduleIntervalRequest = {
  networkId: string;
  mode: "work_interval";
  branchId: string;
  employeeId: string;
  startsAt: string;
  endsAt: string;
  kind: ScheduleKind;
  note?: string;
  intervalId?: string;
  expectedRevision?: number;
};
export const scheduleContextKey = (context: ScheduleContext) =>
  JSON.stringify([
    context.userId,
    context.networkId,
    context.branchId,
    context.employeeId,
    context.timeZone,
  ]);
export const intervalKindLabels: Record<string, string> = {
  work: "Рабочее время",
  break: "Перерыв",
  absence: "Отсутствие",
  maintenance: "Обслуживание",
};

export function scheduleWeek(date: string, timeZone: string) {
  const chosen = Temporal.PlainDate.from(date);
  const start = chosen.subtract({ days: chosen.dayOfWeek - 1 });
  const days = Array.from({ length: 7 }, (_, index) =>
    start.add({ days: index }).toString(),
  );
  return {
    days,
    from: start.toZonedDateTime(timeZone).toInstant().toString(),
    to: start.add({ days: 7 }).toZonedDateTime(timeZone).toInstant().toString(),
  };
}

export function intervalsForDay(
  records: RecordData[],
  day: string,
  context: ScheduleContext,
) {
  const start = Temporal.PlainDate.from(day)
    .toZonedDateTime(context.timeZone)
    .toInstant();
  const end = Temporal.PlainDate.from(day)
    .add({ days: 1 })
    .toZonedDateTime(context.timeZone)
    .toInstant();
  return records
    .filter(
      (record) =>
        record.employee_id === context.employeeId &&
        record.branch_id === context.branchId &&
        (!record.network_id || record.network_id === context.networkId) &&
        Temporal.Instant.compare(
          Temporal.Instant.from(String(record.starts_at)),
          end,
        ) < 0 &&
        Temporal.Instant.compare(
          Temporal.Instant.from(String(record.ends_at)),
          start,
        ) > 0,
    )
    .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)))
    .map((record) => {
      const originalStart = Temporal.Instant.from(String(record.starts_at));
      const originalEnd = Temporal.Instant.from(String(record.ends_at));
      const clippedStart =
        Temporal.Instant.compare(originalStart, start) < 0
          ? start
          : originalStart;
      const clippedEnd =
        Temporal.Instant.compare(originalEnd, end) > 0 ? end : originalEnd;
      const time = (value: Temporal.Instant) =>
        value
          .toZonedDateTimeISO(context.timeZone)
          .toPlainTime()
          .toString({ smallestUnit: "minute" });
      return {
        record,
        startsAt: time(clippedStart),
        endsAt: clippedEnd.equals(end) ? "24:00" : time(clippedEnd),
      };
    });
}

/** No guessed shifts: both times must be explicitly supplied by the operator. */
export function scheduleRequests(
  context: ScheduleContext,
  days: string[],
  startTime: string,
  endTime: string,
  kind: ScheduleKind,
  note: string,
  existing?: RecordData,
): ScheduleIntervalRequest[] {
  if (!days.length || !startTime || !endTime)
    throw Error("Выберите дни и укажите начало и окончание.");
  if (
    existing &&
    (existing.employee_id !== context.employeeId ||
      existing.branch_id !== context.branchId ||
      (existing.network_id && existing.network_id !== context.networkId))
  )
    throw Error("Интервал относится к другому сотруднику или филиалу.");
  const start = Temporal.PlainTime.from(startTime),
    end = Temporal.PlainTime.from(endTime);
  if (Temporal.PlainTime.compare(start, end) >= 0)
    throw Error(
      "Окончание должно быть позже начала. Для ночной смены добавьте отдельные интервалы по дням.",
    );
  const dates = [...new Set(days)].sort();
  if (existing && dates.length !== 1)
    throw Error("Изменяйте один интервал за раз.");
  return dates.map((date) => ({
    networkId: context.networkId,
    mode: "work_interval",
    branchId: context.branchId,
    employeeId: context.employeeId,
    startsAt: Temporal.PlainDate.from(date)
      .toPlainDateTime(start)
      .toZonedDateTime(context.timeZone, { disambiguation: "reject" })
      .toInstant()
      .toString(),
    endsAt: Temporal.PlainDate.from(date)
      .toPlainDateTime(end)
      .toZonedDateTime(context.timeZone, { disambiguation: "reject" })
      .toInstant()
      .toString(),
    kind,
    ...(note.trim() ? { note: note.trim() } : {}),
    ...(existing
      ? { intervalId: existing.recordID, expectedRevision: existing.revision }
      : {}),
  }));
}
export function sameScheduleTarget(
  request: Record<string, unknown>,
  context: ScheduleContext,
) {
  return (
    request.mode === "work_interval" &&
    request.networkId === context.networkId &&
    request.branchId === context.branchId &&
    request.employeeId === context.employeeId &&
    !request.resourceId
  );
}

export type ScheduleRemovalRequest = {
  networkId: string;
  mode: "work_interval_delete";
  branchId: string;
  employeeId: string;
  intervals: { intervalId: string; expectedRevision: number }[];
};
export function scheduleRemoval(
  context: ScheduleContext,
  days: string[],
  records: RecordData[],
): ScheduleRemovalRequest {
  const selected = new Set(days);
  const candidates = new Map<string, RecordData>();
  for (const day of selected)
    for (const { record } of intervalsForDay(records, day, context)) {
      if (record.kind === "work") candidates.set(record.recordID, record);
    }
  if (!candidates.size) throw Error("В выбранных днях нет рабочих интервалов.");
  if (candidates.size > 100)
    throw Error("Выберите не более 100 рабочих интервалов.");
  for (const record of candidates.values()) {
    const start = Temporal.Instant.from(String(record.starts_at));
    const end = Temporal.Instant.from(String(record.ends_at));
    let day = start.toZonedDateTimeISO(context.timeZone).toPlainDate();
    while (
      Temporal.Instant.compare(
        day.toZonedDateTime(context.timeZone).toInstant(),
        end,
      ) < 0
    ) {
      if (!selected.has(day.toString()))
        throw Error(
          "Рабочий интервал пересекает невыбранный день. Выберите все дни этого интервала.",
        );
      day = day.add({ days: 1 });
    }
  }
  return {
    networkId: context.networkId,
    branchId: context.branchId,
    employeeId: context.employeeId,
    mode: "work_interval_delete",
    intervals: [...candidates.values()].map((record) => ({
      intervalId: record.recordID,
      expectedRevision: record.revision,
    })),
  };
}

export function confirmedScheduleInterval(
  outcome: ActionOutcome,
  request: ScheduleIntervalRequest,
) {
  const record = outcome.result?.interval as RecordData | undefined;
  return (
    outcome.ok === true &&
    outcome.workflow === "WF-04" &&
    record?.module === "work_intervals" &&
    record.network_id === request.networkId &&
    record.branch_id === request.branchId &&
    record.employee_id === request.employeeId &&
    !record.resource_id &&
    record.kind === request.kind &&
    Date.parse(String(record.starts_at)) === Date.parse(request.startsAt) &&
    Date.parse(String(record.ends_at)) === Date.parse(request.endsAt) &&
    (record.note ?? "") === (request.note ?? "") &&
    Number.isSafeInteger(record.revision) &&
    record.revision > 0 &&
    (!request.intervalId ||
      (record.recordID === request.intervalId &&
        record.revision === Number(request.expectedRevision) + 1))
  );
}
export function confirmedScheduleRemoval(
  outcome: ActionOutcome,
  request: ScheduleRemovalRequest,
) {
  const ids = outcome.result?.removedIntervalIds;
  return (
    outcome.ok === true &&
    outcome.workflow === "WF-04" &&
    Array.isArray(ids) &&
    ids.length === request.intervals.length &&
    new Set(ids).size === ids.length &&
    request.intervals.every((item) => ids.includes(item.intervalId))
  );
}

export function validStoredScheduleRequest(request: Record<string, unknown>) {
  if (
    !["networkId", "branchId", "employeeId"].every(
      (key) =>
        typeof request[key] === "string" && /^\d+$/.test(String(request[key])),
    )
  )
    return false;
  if (request.mode === "work_interval_delete")
    return (
      Array.isArray(request.intervals) &&
      request.intervals.length > 0 &&
      request.intervals.length <= 100 &&
      request.intervals.every(
        (item) =>
          item &&
          typeof item === "object" &&
          /^\d+$/.test(item.intervalId) &&
          Number.isSafeInteger(item.expectedRevision) &&
          item.expectedRevision >= 0,
      )
    );
  return (
    request.mode === "work_interval" &&
    request.resourceId === undefined &&
    ["work", "break", "absence", "maintenance"].includes(
      String(request.kind),
    ) &&
    Number.isFinite(Date.parse(String(request.startsAt))) &&
    Date.parse(String(request.startsAt)) < Date.parse(String(request.endsAt)) &&
    (!request.intervalId ||
      (/^\d+$/.test(String(request.intervalId)) &&
        Number.isSafeInteger(request.expectedRevision) &&
        Number(request.expectedRevision) >= 0))
  );
}
