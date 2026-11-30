import { daySegments } from "./time-layout";

export type CalendarWorkInterval = {
  id: string;
  employeeId: string;
  kind: string;
  startsAt: string;
  endsAt: string;
};

export type CalendarWorkWindow = { startMinute: number; endMinute: number };

function merge(windows: CalendarWorkWindow[]): CalendarWorkWindow[] {
  const result: CalendarWorkWindow[] = [];
  for (const window of [...windows].sort((a, b) => a.startMinute - b.startMinute)) {
    const last = result.at(-1);
    if (last && window.startMinute <= last.endMinute)
      last.endMinute = Math.max(last.endMinute, window.endMinute);
    else result.push({ ...window });
  }
  return result;
}

/** Local working windows, excluding breaks and absences, for one master and day. */
export function calendarWorkWindows(
  intervals: CalendarWorkInterval[],
  employeeId: string,
  date: string,
  timeZone: string,
): CalendarWorkWindow[] {
  const relevant = intervals.filter((row) => row.employeeId === employeeId);
  const segments = (kind: "work" | "exception") =>
    merge(
      daySegments(
        relevant.filter((row) =>
          kind === "work" ? row.kind === "work" : row.kind !== "work",
        ),
        date,
        timeZone,
      ).map(({ startMinute, endMinute }) => ({ startMinute, endMinute })),
    );
  const breaks = segments("exception");
  let windows = segments("work");
  for (const pause of breaks)
    windows = windows.flatMap((window) => {
      if (pause.endMinute <= window.startMinute || pause.startMinute >= window.endMinute)
        return [window];
      return [
        { startMinute: window.startMinute, endMinute: Math.min(pause.startMinute, window.endMinute) },
        { startMinute: Math.max(pause.endMinute, window.startMinute), endMinute: window.endMinute },
      ].filter((part) => part.startMinute < part.endMinute);
    });
  return windows;
}

export function workWindowLabel(windows: CalendarWorkWindow[]): string {
  const clock = (minute: number) =>
    `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  return windows.map((window) => `${clock(window.startMinute)}–${clock(window.endMinute)}`).join(", ");
}
