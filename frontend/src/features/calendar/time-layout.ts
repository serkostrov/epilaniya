import { Temporal } from "@js-temporal/polyfill";

export type TimedAppointment = { id: string; startsAt: string; endsAt: string };
export type DaySegment<T> = {
  appointment: T;
  startMinute: number;
  endMinute: number;
  lane: number;
  lanes: number;
};

/** Keep one hour of context before the first visit, or the current hour on an empty today. */
export function dayScrollOffset({
  firstHour,
  earliestMinute,
  currentHour,
  hourHeight = 88,
}: {
  firstHour: number;
  earliestMinute?: number;
  currentHour?: number;
  hourHeight?: number;
}) {
  const minute =
    earliestMinute ??
    (currentHour === undefined ? firstHour * 60 : currentHour * 60);
  return Math.max(0, ((minute - 60 - firstHour * 60) / 60) * hourHeight);
}

/** Clip by instants first, then display local wall time. Overnight visits appear on both days. */
export function daySegments<T extends TimedAppointment>(
  appointments: T[],
  date: string,
  timeZone: string,
): DaySegment<T>[] {
  const day = Temporal.PlainDate.from(date);
  const startOfDay = day.toZonedDateTime(timeZone);
  const endOfDay = day.add({ days: 1 }).toZonedDateTime(timeZone);
  const rows: DaySegment<T>[] = [];
  for (const appointment of appointments) {
    const start = Temporal.Instant.from(appointment.startsAt);
    const end = Temporal.Instant.from(appointment.endsAt);
    if (
      Temporal.Instant.compare(end, start) <= 0 ||
      Temporal.Instant.compare(end, startOfDay.toInstant()) <= 0 ||
      Temporal.Instant.compare(start, endOfDay.toInstant()) >= 0
    )
      continue;
    const localStart = start.toZonedDateTimeISO(timeZone);
    const localEnd = end.toZonedDateTimeISO(timeZone);
    const startMinute =
      Temporal.Instant.compare(start, startOfDay.toInstant()) <= 0
        ? 0
        : localStart.hour * 60 + localStart.minute;
    const endMinute =
      Temporal.Instant.compare(end, endOfDay.toInstant()) >= 0
        ? 1440
        : localEnd.hour * 60 + localEnd.minute;
    // An offset change can repeat wall time; retain a visible positive span.
    rows.push({
      appointment,
      startMinute,
      endMinute: Math.max(startMinute + 1, endMinute),
      lane: 0,
      lanes: 1,
    });
  }
  rows.sort(
    (a, b) =>
      a.startMinute - b.startMinute ||
      b.endMinute - a.endMinute ||
      a.appointment.id.localeCompare(b.appointment.id),
  );
  let group: DaySegment<T>[] = [];
  let groupEnd = -1;
  let laneEnds: number[] = [];
  const finishGroup = () => {
    for (const row of group) row.lanes = laneEnds.length;
  };
  for (const row of rows) {
    if (row.startMinute >= groupEnd) {
      finishGroup();
      group = [];
      laneEnds = [];
      groupEnd = -1;
    }
    let lane = laneEnds.findIndex((end) => end <= row.startMinute);
    if (lane < 0) lane = laneEnds.length;
    row.lane = lane;
    laneEnds[lane] = row.endMinute;
    groupEnd = Math.max(groupEnd, row.endMinute);
    group.push(row);
  }
  finishGroup();
  return rows;
}

export function calendarDates(date: string, view: "day" | "week" | "list") {
  const selected = Temporal.PlainDate.from(date);
  const first =
    view === "week"
      ? selected.subtract({ days: selected.dayOfWeek - 1 })
      : selected;
  return Array.from({ length: view === "week" ? 7 : 1 }, (_, index) =>
    first.add({ days: index }).toString(),
  );
}

export function timeLabel(instant: string, timeZone: string) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}

export function calendarDateLabel(
  date: string,
  options: Intl.DateTimeFormatOptions = { day: "numeric", month: "long" },
) {
  return new Intl.DateTimeFormat("ru-RU", {
    ...options,
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
}
