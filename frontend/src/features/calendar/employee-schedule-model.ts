import { Temporal } from "@js-temporal/polyfill";
import type { ActionOutcome, RecordData } from "../../lib/types";

export type ScheduleContext = {
  userId: string;
  networkId: string;
  branchId: string;
  employeeId: string;
  timeZone: string;
};
export type ScheduleKind =
  "work" | "break" | "absence" | "maintenance" | "online_block";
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
  online_block: "Онлайн-запись закрыта",
};

export function schedulePeriod(
  date: string,
  timeZone: string,
  view: "month" | "week",
) {
  if (view === "week") return scheduleWeek(date, timeZone);
  const start = Temporal.PlainDate.from(date).with({ day: 1 });
  const end = start.add({ months: 1 });
  return {
    days: Array.from({ length: start.daysInMonth }, (_, index) =>
      start.add({ days: index }).toString(),
    ),
    from: start.toZonedDateTime(timeZone).toInstant().toString(),
    to: end.toZonedDateTime(timeZone).toInstant().toString(),
  };
}

export type ScheduleBreak = {
  startTime: string;
  endTime: string;
  note?: string;
};
export function scheduleBatchRequests(
  context: ScheduleContext,
  days: string[],
  startTime: string,
  endTime: string,
  kind: ScheduleKind,
  note: string,
  pause?: ScheduleBreak,
) {
  const work = scheduleRequests(context, days, startTime, endTime, kind, note);
  if (!pause) return work;
  if (kind !== "work")
    throw Error("Перерыв добавляется только к рабочим дням.");
  const breaks = scheduleRequests(
    context,
    days,
    pause.startTime,
    pause.endTime,
    "break",
    pause.note ?? "",
  );
  return work.flatMap((request, index) => {
    const interval = breaks[index];
    if (
      Date.parse(interval.startsAt) < Date.parse(request.startsAt) ||
      Date.parse(interval.endsAt) > Date.parse(request.endsAt)
    )
      throw Error("Перерыв должен находиться в пределах рабочего времени.");
    return [request, interval];
  });
}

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
    end = Temporal.PlainTime.from(endTime === "24:00" ? "00:00" : endTime);
  if (endTime !== "24:00" && Temporal.PlainTime.compare(start, end) >= 0)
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
      .add({ days: endTime === "24:00" ? 1 : 0 })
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
export function scheduleBreakRemoval(
  context: ScheduleContext,
  record: RecordData,
): ScheduleRemovalRequest {
  if (
    record.module !== "work_intervals" ||
    record.kind !== "break" ||
    record.network_id !== context.networkId ||
    record.branch_id !== context.branchId ||
    record.employee_id !== context.employeeId ||
    record.resource_id ||
    !/^\d+$/.test(record.recordID) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1
  )
    throw Error("Перерыв недоступен. Перечитайте расписание.");
  return {
    networkId: context.networkId,
    branchId: context.branchId,
    employeeId: context.employeeId,
    mode: "work_interval_delete",
    intervals: [
      { intervalId: record.recordID, expectedRevision: record.revision },
    ],
  };
}

export function scheduleRemoval(
  context: ScheduleContext,
  days: string[],
  records: RecordData[],
): ScheduleRemovalRequest {
  const selected = new Set(days);
  const candidates = new Map<string, RecordData>();
  let hasWork = false;
  for (const day of selected)
    for (const { record } of intervalsForDay(records, day, context)) {
      if (record.kind === "work") hasWork = true;
      if (["work", "break", "online_block"].includes(String(record.kind)))
        candidates.set(record.recordID, record);
    }
  if (!hasWork) throw Error("В выбранных днях нет рабочих интервалов.");
  if (candidates.size > 100)
    throw Error("Выберите не более 100 интервалов рабочего расписания.");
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
    ["work", "break", "absence", "maintenance", "online_block"].includes(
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

/** Half-hour selection, including the final cell ending at local midnight. */
export function scheduleSlotRange(anchor: number, current: number) {
  if (
    ![anchor, current].every(
      (value) => Number.isInteger(value) && value >= 0 && value < 48,
    )
  )
    throw Error("Выберите время в пределах дня.");
  const format = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return {
    startTime: format(Math.min(anchor, current) * 30),
    endTime: format((Math.max(anchor, current) + 1) * 30),
  };
}
