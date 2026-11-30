"use client";

import {
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Temporal } from "@js-temporal/polyfill";
import { Plus } from "lucide-react";
import { calendarMarkerEmployeeColumn } from "./calendar-marker-column";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState } from "@/components/shared/async-state";
import { StatusBadge, type StatusTone } from "@/components/shared/status-badge";
import {
  calendarDates,
  calendarDateLabel,
  daySegments,
  dayScrollOffset,
  timeLabel,
  type DaySegment,
} from "./time-layout";
import {
  calendarWorkWindows,
  workWindowLabel,
  type CalendarWorkInterval,
} from "./calendar-work-windows";

export type CalendarAppointment = {
  id: string;
  title: string;
  clientPhone?: string;
  subtitle?: string;
  startsAt: string;
  endsAt: string;
  employeeId?: string;
  resourceId?: string;
  statusLabel?: string;
  tone?: StatusTone;
  onClick?: () => void;
};
/** A source-local start without an invented end; a display candidate never reserves a slot. */
export type CalendarPointVisit = {
  id: string;
  startsAtLocal: string;
  employeeName: string;
  title: string;
  clientPhone?: string;
  service: string;
  status?: string;
  tone?: StatusTone;
  employeeId?: string;
  employeeCandidateId?: string | null;
  onClick?: () => void;
};
export type CalendarArchiveVisit = CalendarPointVisit;
export type CalendarResource = { id: string; name: string };
export type CalendarEmployee = { id: string; name: string };
export type CalendarSlot = { date: string; time: string; employeeId?: string };
export type CalendarBoardProps = {
  date: string;
  view: "day" | "week" | "list";
  timeZone: string;
  appointments: CalendarAppointment[];
  archiveVisits?: CalendarArchiveVisit[];
  pointVisits?: CalendarPointVisit[];
  resources: CalendarResource[];
  employees: CalendarEmployee[];
  employeeNameCandidates?: CalendarEmployee[];
  workIntervals?: CalendarWorkInterval[];
  selectedEmployeeId?: string;
  scaleMinutes?: 5 | 10 | 15;
  onSlotClick?: (slot: CalendarSlot) => void;
  canCreateSlot?: (slot: CalendarSlot) => boolean;
  reschedule?: {
    locked: boolean;
    preview?: CalendarAppointment;
    conflict?: boolean;
    onPreview: (slot: CalendarSlot | undefined) => void;
    onSelect: (slot: CalendarSlot) => void;
  };
  onAppointmentClick: (id: string) => void;
  onArchiveClick?: (id: string) => void;
  renderEmployeeHeader?: (column: {
    employeeId: string;
    date: string;
  }) => ReactNode;
};
type CalendarColumn = {
  id: string;
  name: string;
  date: string;
  employeeId?: string;
  archiveVisits: CalendarArchiveVisit[];
  segments: DaySegment<CalendarAppointment>[];
};

function markerToneStyle(tone: StatusTone): CSSProperties {
  const color =
    tone === "danger"
      ? "destructive"
      : tone === "neutral"
        ? "muted-foreground"
        : tone;
  const background =
    tone === "danger"
      ? "danger-soft"
      : tone === "neutral"
        ? "muted"
        : `${tone}-soft`;
  return {
    color: `var(--${color})`,
    background: `var(--${background})`,
    borderColor: `color-mix(in srgb, var(--${color}) 25%, transparent)`,
  };
}

export function archiveStartMinute(value: string) {
  const match = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]),
    minute = Number(match[2]);
  return hour < 24 && minute < 60 ? hour * 60 + minute : null;
}

function archiveLanes(visits: CalendarArchiveVisit[], hourHeight: number) {
  type Marker = { visit: CalendarArchiveVisit; minute: number; lane: number };
  const rows = visits
    .map((visit) => ({
      visit,
      minute: archiveStartMinute(visit.startsAtLocal),
    }))
    .filter(
      (row): row is { visit: CalendarArchiveVisit; minute: number } =>
        row.minute !== null,
    )
    .sort(
      (a, b) => a.minute - b.minute || a.visit.id.localeCompare(b.visit.id),
    );
  let group: Marker[] = [];
  let laneEnds: number[] = [];
  const result: {
    visit: CalendarArchiveVisit;
    minute: number;
    lane: number;
    lanes: number;
  }[] = [];
  const finish = () => {
    for (const row of group) result.push({ ...row, lanes: laneEnds.length });
  };
  // The 38px marker is a visual label, not an inferred appointment duration.
  const separation = (38 / hourHeight) * 60;
  for (const row of rows) {
    if (row.minute >= Math.max(-1, ...laneEnds)) {
      finish();
      group = [];
      laneEnds = [];
    }
    let lane = laneEnds.findIndex((end) => end <= row.minute);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = row.minute + separation;
    group.push({ ...row, lane });
  }
  finish();
  return result;
}

export function AppointmentCard({
  appointment,
  timeZone,
  onClick,
  density = "comfortable",
  disabled = false,
}: {
  appointment: CalendarAppointment;
  timeZone: string;
  onClick: () => void;
  density?: "compact" | "standard" | "comfortable";
  disabled?: boolean;
}) {
  const time = `${timeLabel(appointment.startsAt, timeZone)}–${timeLabel(appointment.endsAt, timeZone)}`;
  const label = [
    time,
    appointment.title,
    appointment.subtitle,
    appointment.clientPhone,
    appointment.statusLabel,
  ]
    .filter(Boolean)
    .join(", ");
  const compactTextStyle =
    density === "compact" ? { fontSize: 11, lineHeight: "12px" } : undefined;
  return (
    <button
      type="button"
      className="appointment-card"
      disabled={disabled}
      style={
        density === "compact"
          ? {
              minHeight: 22,
              padding: "0 6px",
              gap: 0,
              fontSize: 11,
              lineHeight: "12px",
            }
          : undefined
      }
      data-tone={appointment.tone ?? "info"}
      data-compact={density === "compact" || undefined}
      aria-label={label}
      title={label}
      onClick={appointment.onClick ?? onClick}
    >
      {density === "compact" ? (
        <span
          className="flex w-full min-w-0 items-baseline gap-2"
          style={{ lineHeight: "12px", flexShrink: 0 }}
        >
          <span className="appointment-time shrink-0" style={compactTextStyle}>
            {time}
          </span>
          <strong className="min-w-0 truncate" style={compactTextStyle}>
            {appointment.title}
          </strong>
        </span>
      ) : (
        <>
          <span className="appointment-time">{time}</span>
          <strong>{appointment.title}</strong>
        </>
      )}
      {appointment.clientPhone ? (
        <span
          className="flex w-full min-w-0 items-baseline gap-2"
          style={{ flexShrink: 0, ...compactTextStyle }}
        >
          {appointment.subtitle ? (
            <span
              className="appointment-subtitle min-w-0 flex-1 truncate"
              style={compactTextStyle}
            >
              {appointment.subtitle}
            </span>
          ) : null}
          <span
            className="appointment-time shrink-0 tabular-nums"
            style={compactTextStyle}
          >
            {appointment.clientPhone}
          </span>
        </span>
      ) : appointment.subtitle ? (
        <span
          className="appointment-subtitle w-full min-w-0 truncate"
          style={{ display: "block", flexShrink: 0, ...compactTextStyle }}
        >
          {appointment.subtitle}
        </span>
      ) : null}
      {density === "comfortable" && appointment.statusLabel && (
        <span className="appointment-status">{appointment.statusLabel}</span>
      )}
    </button>
  );
}

export function CalendarSlotButton({
  slot,
  columnName,
  height,
  onSlotClick,
}: {
  slot: CalendarSlot;
  columnName: string;
  height: number;
  onSlotClick: NonNullable<CalendarBoardProps["onSlotClick"]>;
}) {
  return (
    <button
      type="button"
      className="calendar-slot focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      data-hour-start={slot.time.endsWith(":00") || undefined}
      style={{ height }}
      aria-label={`Создать запись: ${calendarDateLabel(slot.date)}, ${slot.time}, ${columnName}`}
      onClick={() => onSlotClick(slot)}
    >
      <Plus aria-hidden="true" className="pointer-coarse:opacity-100" />
    </button>
  );
}

export function CalendarBoard({
  date,
  view,
  timeZone,
  appointments,
  archiveVisits = [],
  pointVisits = [],
  resources,
  employees,
  employeeNameCandidates = employees,
  workIntervals,
  selectedEmployeeId,
  scaleMinutes = 15,
  onSlotClick,
  canCreateSlot,
  reschedule,
  onAppointmentClick,
  onArchiveClick,
  renderEmployeeHeader,
}: CalendarBoardProps) {
  const reschedulePreview = reschedule?.preview;
  const markers = useMemo(
    () => [...pointVisits, ...archiveVisits],
    [pointVisits, archiveVisits],
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const fitAvailableHeight = () => {
      // The toolbar can wrap and optional archive rows can move the board down.
      // Measure its actual top instead of reserving a fixed number of pixels.
      const footer = document.querySelector("[data-calendar-reschedule-bar]");
      scroll.style.maxHeight = `${Math.max(160, window.innerHeight - scroll.getBoundingClientRect().top - (footer?.getBoundingClientRect().height ?? 0) - 24)}px`;
    };
    fitAvailableHeight();
    window.addEventListener("resize", fitAvailableHeight);
    window.visualViewport?.addEventListener("resize", fitAvailableHeight);
    const observer = new ResizeObserver(fitAvailableHeight);
    const page = scroll.closest(".calendar-page");
    if (page) {
      for (const child of page.children) {
        if (child !== scroll.parentElement) observer.observe(child);
      }
    }
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fitAvailableHeight);
      window.visualViewport?.removeEventListener("resize", fitAvailableHeight);
    };
  }, [view, Boolean(reschedule)]);
  const positionedView = useRef<string | null>(null);
  const dates = useMemo(() => calendarDates(date, view), [date, view]);
  const columns = useMemo<CalendarColumn[]>(() => {
    if (view === "week")
      return dates.map((day) => ({
        id: day,
        date: day,
        employeeId: selectedEmployeeId || undefined,
        name: calendarDateLabel(day, {
          weekday: "short",
          day: "numeric",
          month: "short",
        }),
        segments: daySegments(appointments, day, timeZone),
        archiveVisits: markers.filter((visit) =>
          visit.startsAtLocal.startsWith(`${day}T`),
        ),
      }));
    const employeeIds = new Set(employees.map((employee) => employee.id));
    const markerEmployeeColumns = new Map(
      markers.map((visit) => [
        visit,
        calendarMarkerEmployeeColumn(visit, employees, employeeNameCandidates),
      ]),
    );
    const sourceNames = [
      ...new Set(
        markers
          .filter(
            (visit) =>
              visit.startsAtLocal.startsWith(`${date}T`) &&
              !markerEmployeeColumns.get(visit),
          )
          .map((visit) => visit.employeeName),
      ),
    ].sort((a, b) => a.localeCompare(b, "ru"));
    const hasUnassigned = appointments.some(
      (appointment) =>
        !appointment.employeeId || !employeeIds.has(appointment.employeeId),
    );
    const visibleEmployees = [
      ...employees,
      ...(hasUnassigned || (employees.length === 0 && sourceNames.length === 0)
        ? [
            {
              id: "__unassigned",
              name: employees.length
                ? "Без сотрудника"
                : "Сотрудников пока нет",
            },
          ]
        : []),
    ];
    const liveColumns: CalendarColumn[] = visibleEmployees.map((employee) => ({
      id: employee.id,
      date,
      name: employee.name,
      employeeId: employee.id === "__unassigned" ? undefined : employee.id,
      segments: daySegments(
        appointments.filter((appointment) =>
          employee.id === "__unassigned"
            ? !appointment.employeeId ||
              !employeeIds.has(appointment.employeeId)
            : appointment.employeeId === employee.id,
        ),
        date,
        timeZone,
      ),
      archiveVisits: markers.filter(
        (visit) =>
          markerEmployeeColumns.get(visit) === employee.id &&
          visit.startsAtLocal.startsWith(`${date}T`),
      ),
    }));
    const sourceColumns: CalendarColumn[] = sourceNames.map((name) => ({
      id: `legacy:${name}`,
      date,
      name,
      segments: [],
      archiveVisits: markers.filter(
        (visit) =>
          visit.employeeName === name &&
          !markerEmployeeColumns.get(visit) &&
          visit.startsAtLocal.startsWith(`${date}T`),
      ),
    }));
    return [...liveColumns, ...sourceColumns];
  }, [
    appointments,
    markers,
    date,
    dates,
    employees,
    employeeNameCandidates,
    timeZone,
    view,
    selectedEmployeeId,
  ]);
  const windowsByColumn = useMemo(
    () =>
      new Map(
        columns.map((column) => [
          column.id,
          workIntervals && column.employeeId
            ? calendarWorkWindows(
                workIntervals,
                column.employeeId,
                column.date,
                timeZone,
              )
            : [],
        ]),
      ),
    [columns, workIntervals, timeZone],
  );
  const workWindows = [...windowsByColumn.values()].flat();
  const hourHeight = { 5: 288, 10: 180, 15: 120 }[scaleMinutes];
  const segments = columns.flatMap((column) => column.segments);
  const archiveMinutes = columns.flatMap((column) =>
    column.archiveVisits
      .map((visit) => archiveStartMinute(visit.startsAtLocal))
      .filter((minute): minute is number => minute !== null),
  );
  const firstHour = Math.max(
    0,
    Math.min(
      8,
      ...segments.map((segment) => Math.floor(segment.startMinute / 60)),
      ...archiveMinutes.map((minute) => Math.floor(minute / 60)),
      ...workWindows.map((window) => Math.floor(window.startMinute / 60)),
    ),
  );
  const lastHour = Math.min(
    24,
    Math.max(
      21,
      ...segments.map((segment) => Math.ceil(segment.endMinute / 60)),
      ...archiveMinutes.map((minute) => Math.ceil((minute + 1) / 60)),
      ...workWindows.map((window) => Math.ceil(window.endMinute / 60)),
    ),
  );
  const hours = Array.from(
    { length: lastHour - firstHour },
    (_, index) => firstHour + index,
  );
  const earliestMinute =
    segments.length || archiveMinutes.length || workWindows.length
      ? Math.min(
          ...segments.map((segment) => segment.startMinute),
          ...archiveMinutes,
          ...workWindows.map((window) => window.startMinute),
        )
      : undefined;

  useLayoutEffect(() => {
    const viewKey = `${view}:${date}:${timeZone}`;
    if (positionedView.current === viewKey) return;
    positionedView.current = viewKey;
    if (view !== "day" || !scrollRef.current) return;
    const now = Temporal.Now.zonedDateTimeISO(timeZone);
    scrollRef.current.scrollTop = dayScrollOffset({
      firstHour,
      earliestMinute,
      currentHour: now.toPlainDate().toString() === date ? now.hour : undefined,
      hourHeight,
    });
    // Refetches and filter changes retain the user's scroll position for this view.
  }, [date, view, timeZone, firstHour, earliestMinute, hourHeight]);

  if (view === "list") {
    const dayAppointments = daySegments(appointments, date, timeZone).map(
      (segment) => segment.appointment,
    );
    return (
      <section className="calendar-surface" aria-label="Список записей">
        {dayAppointments.length === 0 && markers.length === 0 ? (
          <EmptyState
            title="На этот день записей нет"
            description="Выберите другую дату или добавьте запись."
          >
            {onSlotClick &&
              (!canCreateSlot || canCreateSlot({ date, time: "09:00" })) && (
                <Button onClick={() => onSlotClick({ date, time: "09:00" })}>
                  <Plus aria-hidden="true" data-icon="inline-start" />
                  Добавить запись
                </Button>
              )}
          </EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Время</TableHead>
                <TableHead>Клиент и услуги</TableHead>
                <TableHead>Статус</TableHead>
                <TableHead>Аппарат</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[
                ...dayAppointments.map((appointment) => ({
                  kind: "current" as const,
                  start: timeLabel(appointment.startsAt, timeZone),
                  appointment,
                })),
                ...markers
                  .filter((visit) => visit.startsAtLocal.startsWith(`${date}T`))
                  .map((visit) => ({
                    kind: "archive" as const,
                    start: visit.startsAtLocal.slice(11, 16),
                    visit,
                  })),
              ]
                .sort((a, b) => a.start.localeCompare(b.start))
                .map((item) =>
                  item.kind === "current" ? (
                    <TableRow key={item.appointment.id}>
                      <TableCell className="tabular-nums">
                        {timeLabel(item.appointment.startsAt, timeZone)}–
                        {timeLabel(item.appointment.endsAt, timeZone)}
                      </TableCell>
                      <TableCell>
                        <button
                          className="text-link"
                          disabled={Boolean(reschedule)}
                          onClick={
                            item.appointment.onClick ??
                            (() => onAppointmentClick(item.appointment.id))
                          }
                        >
                          {item.appointment.title}
                        </button>
                        {item.appointment.clientPhone ? (
                          <p className="tabular-nums">
                            {item.appointment.clientPhone}
                          </p>
                        ) : null}
                        {item.appointment.subtitle && (
                          <p className="text-muted-foreground">
                            {item.appointment.subtitle}
                          </p>
                        )}
                      </TableCell>
                      <TableCell>
                        {item.appointment.statusLabel ? (
                          <StatusBadge
                            label={item.appointment.statusLabel}
                            tone={item.appointment.tone}
                          />
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell>
                        {resources.find(
                          (resource) =>
                            resource.id === item.appointment.resourceId,
                        )?.name ?? "—"}
                      </TableCell>
                    </TableRow>
                  ) : (
                    <TableRow key={`legacy:${item.visit.id}`}>
                      <TableCell className="tabular-nums">
                        {item.start} · начало
                      </TableCell>
                      <TableCell>
                        <button
                          type="button"
                          className="text-link"
                          onClick={
                            item.visit.onClick ??
                            (() => onArchiveClick?.(item.visit.id))
                          }
                        >
                          {item.visit.title}
                        </button>
                        {item.visit.clientPhone ? (
                          <p className="tabular-nums">
                            {item.visit.clientPhone}
                          </p>
                        ) : null}
                        {item.visit.service ? (
                          <p className="break-words text-muted-foreground">
                            {item.visit.service}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        {item.visit.status ? (
                          <StatusBadge
                            label={item.visit.status}
                            tone={item.visit.tone}
                          />
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell>—</TableCell>
                    </TableRow>
                  ),
                )}
            </TableBody>
          </Table>
        )}
      </section>
    );
  }

  return (
    <section
      className="calendar-surface"
      aria-label={view === "week" ? "Календарь на неделю" : "Календарь на день"}
    >
      {segments.length === 0 && archiveMinutes.length === 0 && (
        <p className="calendar-empty-note" role="status">
          Записей на выбранный период пока нет.
        </p>
      )}
      <div
        ref={scrollRef}
        className="calendar-scroll"
        tabIndex={0}
        role="region"
        aria-label="Расписание; область прокручивается по горизонтали"
      >
        <div
          className="calendar-grid"
          style={
            {
              "--calendar-columns": columns.length,
              "--calendar-hour-height": `${hourHeight}px`,
            } as CSSProperties
          }
        >
          <div className="calendar-axis-heading">Время</div>
          {columns.map((column) => (
            <div
              className="calendar-column-heading"
              key={column.id}
              data-selected={column.date === date || undefined}
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-1">
                <strong className="min-w-0 truncate">{column.name}</strong>
                {column.employeeId
                  ? renderEmployeeHeader?.({
                      employeeId: column.employeeId,
                      date: column.date,
                    })
                  : null}
              </div>
              {(windowsByColumn.get(column.id)?.length ?? 0) > 0 && (
                <span className="tabular-nums">
                  {workWindowLabel(windowsByColumn.get(column.id) ?? [])}
                </span>
              )}
              {view === "week" && (
                <span>
                  {column.segments.length || column.archiveVisits.length
                    ? `${column.segments.length + column.archiveVisits.length} записей`
                    : "Нет записей"}
                </span>
              )}
            </div>
          ))}
          <div className="calendar-time-axis">
            {hours.map((hour) => (
              <div key={hour}>
                <time>{String(hour).padStart(2, "0")}:00</time>
              </div>
            ))}
          </div>
          {columns.map((column) => (
            <div
              key={column.id}
              className="calendar-day-column"
              style={{ height: hours.length * hourHeight }}
            >
              {(() => {
                const windows = windowsByColumn.get(column.id) ?? [];
                const scheduleKnown = Boolean(
                  workIntervals && column.employeeId,
                );
                return hours.flatMap((hour) =>
                  Array.from(
                    { length: 60 / scaleMinutes },
                    (_, index) => index * scaleMinutes,
                  ).map((minute) => {
                    const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
                    const startMinute = hour * 60 + minute;
                    const working = windows.some(
                      (window) =>
                        window.startMinute <= startMinute &&
                        startMinute < window.endMinute,
                    );
                    const occupied =
                      view === "day" &&
                      (column.segments.some(
                        (segment) =>
                          segment.startMinute <= startMinute &&
                          startMinute < segment.endMinute,
                      ) ||
                        column.archiveVisits.some(
                          (visit) =>
                            archiveStartMinute(visit.startsAtLocal) ===
                            startMinute,
                        ));
                    const slot: CalendarSlot = {
                      date: column.date,
                      time,
                      ...(column.employeeId
                        ? { employeeId: column.employeeId }
                        : {}),
                    };
                    if (reschedule && column.employeeId)
                      return (
                        <button
                          key={time}
                          type="button"
                          className="calendar-slot focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                          style={{ height: (hourHeight * scaleMinutes) / 60 }}
                          data-hour-start={minute === 0 || undefined}
                          aria-label={`Перенести запись: ${calendarDateLabel(slot.date)}, ${slot.time}, ${column.name}`}
                          disabled={reschedule.locked}
                          onPointerEnter={() => reschedule.onPreview(slot)}
                          onFocus={() => reschedule.onPreview(slot)}
                          onPointerLeave={() => reschedule.onPreview(undefined)}
                          onBlur={() => reschedule.onPreview(undefined)}
                          onClick={() => reschedule.onSelect(slot)}
                        />
                      );
                    return onSlotClick &&
                      !occupied &&
                      (!canCreateSlot || canCreateSlot(slot)) ? (
                      <CalendarSlotButton
                        key={time}
                        slot={slot}
                        columnName={column.name}
                        height={(hourHeight * scaleMinutes) / 60}
                        onSlotClick={onSlotClick}
                      />
                    ) : (
                      <div
                        key={time}
                        className="calendar-slot"
                        data-hour-start={minute === 0 || undefined}
                        data-working={scheduleKnown ? working : undefined}
                        style={{ height: (hourHeight * scaleMinutes) / 60 }}
                      />
                    );
                  }),
                );
              })()}
              {column.segments.map((segment) => (
                <div
                  className="calendar-event-position"
                  key={segment.appointment.id}
                  data-overlapping={segment.lanes > 1 || undefined}
                  style={{
                    pointerEvents: reschedule ? "none" : undefined,
                    top:
                      ((segment.startMinute - firstHour * 60) / 60) *
                        hourHeight +
                      2,
                    height: Math.max(
                      22,
                      ((segment.endMinute - segment.startMinute) / 60) *
                        hourHeight -
                        4,
                    ),
                    left: `calc(${(segment.lane / segment.lanes) * 100}% + 4px)`,
                    width: `calc(${100 / segment.lanes}% - 8px)`,
                  }}
                >
                  <AppointmentCard
                    appointment={segment.appointment}
                    disabled={Boolean(reschedule)}
                    timeZone={timeZone}
                    density={
                      segment.endMinute - segment.startMinute < 60
                        ? "compact"
                        : segment.endMinute - segment.startMinute < 90
                          ? "standard"
                          : "comfortable"
                    }
                    onClick={() => onAppointmentClick(segment.appointment.id)}
                  />
                </div>
              ))}
              {reschedulePreview &&
              (!column.employeeId ||
                column.employeeId === reschedulePreview.employeeId)
                ? daySegments([reschedulePreview], column.date, timeZone).map(
                    (segment) => (
                      <div
                        key="reschedule-preview"
                        data-calendar-reschedule-preview
                        aria-hidden="true"
                        className={`pointer-events-none absolute inset-x-1 overflow-hidden rounded-md border-2 border-dashed p-2 text-sm ${reschedule?.conflict ? "border-destructive bg-destructive/10" : "border-primary bg-primary/10"}`}
                        style={{
                          top:
                            ((segment.startMinute - firstHour * 60) / 60) *
                            hourHeight,
                          height:
                            ((segment.endMinute - segment.startMinute) / 60) *
                            hourHeight,
                        }}
                      >
                        <div className="tabular-nums">
                          {timeLabel(reschedulePreview.startsAt, timeZone)}–
                          {timeLabel(reschedulePreview.endsAt, timeZone)}
                        </div>
                        <strong className="block truncate">
                          {reschedulePreview.title}
                        </strong>
                        <span className="block truncate">
                          {reschedulePreview.subtitle}
                        </span>
                      </div>
                    ),
                  )
                : null}
              {archiveLanes(column.archiveVisits, hourHeight).map(
                ({ visit, minute, lane, lanes }) => (
                  <div
                    className="calendar-archive-position"
                    key={visit.id}
                    style={{
                      pointerEvents: reschedule ? "none" : undefined,
                      top: ((minute - firstHour * 60) / 60) * hourHeight + 2,
                      left:
                        view === "week"
                          ? `calc(${50 + (lane / lanes) * 50}% + 4px)`
                          : `calc(${(lane / lanes) * 100}% + 4px)`,
                      width:
                        view === "week"
                          ? `calc(${50 / lanes}% - 8px)`
                          : `calc(${100 / lanes}% - 8px)`,
                    }}
                  >
                    <button
                      type="button"
                      className="calendar-archive-marker"
                      data-tone={visit.tone ?? "neutral"}
                      style={markerToneStyle(visit.tone ?? "neutral")}
                      disabled={Boolean(reschedule)}
                      onClick={
                        visit.onClick ?? (() => onArchiveClick?.(visit.id))
                      }
                      aria-label={`Запись, ${visit.startsAtLocal.slice(11, 16)}, ${[visit.title, visit.service, visit.clientPhone].filter(Boolean).join(", ")}. Время окончания неизвестно`}
                      title={[
                        visit.startsAtLocal.slice(11, 16),
                        visit.title,
                        visit.service,
                        visit.clientPhone,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      {visit.clientPhone ? (
                        <span className="calendar-archive-time flex w-full min-w-0 items-baseline gap-2">
                          <span className="min-w-0 truncate">
                            {visit.startsAtLocal.slice(11, 16)} · начало
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {visit.clientPhone}
                          </span>
                        </span>
                      ) : (
                        <span className="calendar-archive-time">
                          {visit.startsAtLocal.slice(11, 16)} · начало
                        </span>
                      )}
                      <strong>
                        {visit.title}
                        {visit.service ? (
                          <span className="font-normal">
                            {" "}
                            · {visit.service}
                          </span>
                        ) : null}
                      </strong>
                    </button>
                  </div>
                ),
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
