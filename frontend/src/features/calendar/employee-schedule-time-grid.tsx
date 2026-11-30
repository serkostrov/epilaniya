"use client";

import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  intervalKindLabels,
  intervalsForDay,
  scheduleSlotRange,
} from "./employee-schedule-model";
import type { EmployeeScheduleWeekProps } from "./employee-schedule-week";

const ROW_HEIGHT = 32;
const SLOT_COUNT = 48;
const minute = (value: string) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const slots = Array.from({ length: SLOT_COUNT }, (_, index) => index);
type Selection = { dayIndex: number; start: number; end: number };

export function EmployeeScheduleTimeGrid(props: EmployeeScheduleWeekProps) {
  const { context, days, intervals, canEdit } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const cells = useRef<(HTMLButtonElement | null)[][]>([]);
  const drag = useRef<Selection | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [focus, setFocus] = useState({ dayIndex: 0, slot: 16 });
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 16 * ROW_HEIGHT;
  }, []);
  const dayLabel = (day: string) =>
    new Intl.DateTimeFormat("ru-RU", {
      timeZone: "UTC",
      weekday: "short",
      day: "numeric",
      month: "short",
    }).format(new Date(`${day}T12:00:00Z`));
  const add = (range: Selection) => {
    const time = scheduleSlotRange(range.start, range.end);
    props.onSelectTime?.(days[range.dayIndex], time.startTime, time.endTime);
    setSelection(null);
  };
  return (
    <div
      ref={scrollRef}
      className="max-h-[calc(100dvh-320px)] min-h-80 overflow-auto overscroll-contain rounded-lg border"
      aria-label="Недельная сетка времени"
    >
      <div className="min-w-[740px]">
        <div className="sticky top-0 z-30 grid grid-cols-[52px_repeat(7,minmax(0,1fr))] border-b bg-background">
          <span className="py-3 text-center text-xs text-muted-foreground">
            Время
          </span>
          {days.map((day) => (
            <div
              key={day}
              className="flex min-h-12 items-center justify-center gap-2 border-l px-1 text-sm font-medium"
            >
              {dayLabel(day)}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-[52px_repeat(7,minmax(0,1fr))]">
          <div
            aria-hidden="true"
            className="relative"
            style={{ height: SLOT_COUNT * ROW_HEIGHT }}
          >
            {slots
              .filter((slot) => slot % 2 === 0)
              .map((slot) => (
                <span
                  key={slot}
                  className="absolute right-2 text-xs tabular-nums text-muted-foreground"
                  style={{ top: slot * ROW_HEIGHT + 2 }}
                >
                  {scheduleSlotRange(slot, slot).startTime}
                </span>
              ))}
          </div>
          {days.map((day, dayIndex) => (
            <div
              key={day}
              className="relative border-l"
              style={{ height: SLOT_COUNT * ROW_HEIGHT }}
              onPointerDown={(event) => {
                if (
                  !canEdit ||
                  !props.onSelectTime ||
                  event.button !== 0 ||
                  event.pointerType === "touch"
                )
                  return;
                const target = (
                  event.target as HTMLElement
                ).closest<HTMLElement>("[data-time-slot]");
                if (!target) return;
                const slot = Number(target.dataset.timeSlot);
                drag.current = { dayIndex, start: slot, end: slot };
                setSelection(drag.current);
                setFocus({ dayIndex, slot });
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!drag.current || drag.current.dayIndex !== dayIndex) return;
                const slot = Math.min(
                  SLOT_COUNT - 1,
                  Math.max(
                    0,
                    Math.floor(
                      (event.clientY -
                        event.currentTarget.getBoundingClientRect().top) /
                        ROW_HEIGHT,
                    ),
                  ),
                );
                drag.current = { ...drag.current, end: slot };
                setSelection(drag.current);
              }}
              onPointerUp={(event) => {
                if (!drag.current || drag.current.dayIndex !== dayIndex) return;
                const range = drag.current;
                drag.current = null;
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  event.currentTarget.releasePointerCapture(event.pointerId);
                add(range);
              }}
              onPointerCancel={() => {
                drag.current = null;
                setSelection(null);
              }}
            >
              {slots.map((slot) => {
                const time = scheduleSlotRange(slot, slot);
                const selected =
                  selection?.dayIndex === dayIndex &&
                  slot >= Math.min(selection.start, selection.end) &&
                  slot <= Math.max(selection.start, selection.end);
                return (
                  <button
                    key={slot}
                    type="button"
                    data-time-slot={slot}
                    ref={(element) => {
                      (cells.current[dayIndex] ??= [])[slot] = element;
                    }}
                    tabIndex={
                      focus.dayIndex === dayIndex && focus.slot === slot
                        ? 0
                        : -1
                    }
                    disabled={!canEdit || !props.onSelectTime}
                    aria-label={`${dayLabel(day)}, ${time.startTime}–${time.endTime}: добавить интервал`}
                    className={cn(
                      "group absolute inset-x-0 flex items-center justify-center border-b text-left outline-none hover:bg-accent focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      slot % 2 === 0 ? "border-border" : "border-border/50",
                      selected && "bg-accent",
                    )}
                    style={{ top: slot * ROW_HEIGHT, height: ROW_HEIGHT }}
                    onFocus={() => setFocus({ dayIndex, slot })}
                    onClick={(event) => {
                      if (
                        event.detail === 0 ||
                        (event.nativeEvent instanceof PointerEvent &&
                          event.nativeEvent.pointerType === "touch")
                      )
                        add({ dayIndex, start: slot, end: slot });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        add(
                          selection?.dayIndex === dayIndex
                            ? selection
                            : { dayIndex, start: slot, end: slot },
                        );
                        return;
                      }
                      if (event.key === "Escape") {
                        setSelection(null);
                        return;
                      }
                      if (
                        ![
                          "ArrowUp",
                          "ArrowDown",
                          "ArrowLeft",
                          "ArrowRight",
                          "Home",
                          "End",
                        ].includes(event.key)
                      )
                        return;
                      event.preventDefault();
                      const nextDay = Math.max(
                        0,
                        Math.min(
                          6,
                          dayIndex +
                            (event.key === "ArrowRight"
                              ? 1
                              : event.key === "ArrowLeft"
                                ? -1
                                : 0),
                        ),
                      );
                      const nextSlot =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? SLOT_COUNT - 1
                            : Math.max(
                                0,
                                Math.min(
                                  SLOT_COUNT - 1,
                                  slot +
                                    (event.key === "ArrowDown"
                                      ? 1
                                      : event.key === "ArrowUp"
                                        ? -1
                                        : 0),
                                ),
                              );
                      if (event.shiftKey && nextDay === dayIndex)
                        setSelection({
                          dayIndex,
                          start:
                            selection?.dayIndex === dayIndex
                              ? selection.start
                              : slot,
                          end: nextSlot,
                        });
                      else setSelection(null);
                      setFocus({ dayIndex: nextDay, slot: nextSlot });
                      cells.current[nextDay]?.[nextSlot]?.focus();
                    }}
                  >
                    <Plus
                      aria-hidden="true"
                      className="size-4 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                    />
                  </button>
                );
              })}
              {intervalsForDay(intervals, day, context).map(
                ({ record, startsAt, endsAt }) => (
                  <button
                    key={record.recordID}
                    type="button"
                    data-schedule-interval={record.recordID}
                    disabled={
                      !canEdit ||
                      !["work", "break"].includes(String(record.kind))
                    }
                    aria-disabled={
                      !canEdit ||
                      !["work", "break"].includes(String(record.kind))
                    }
                    aria-label={`${intervalKindLabels[String(record.kind)] ?? "Интервал"}, ${dayLabel(day)}, ${startsAt}–${endsAt}${canEdit && ["work", "break"].includes(String(record.kind)) ? ": изменить" : ""}`}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      drag.current = null;
                      setSelection(null);
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelection(null);
                      if (
                        canEdit &&
                        ["work", "break"].includes(String(record.kind))
                      )
                        props.onEdit(record);
                    }}
                    className={cn(
                      "absolute z-10 flex flex-col overflow-hidden rounded-md border px-2 py-1 text-left text-xs focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-ring",
                      record.kind === "work"
                        ? "left-1 right-5 bg-primary/15 text-foreground"
                        : "left-5 right-1 bg-muted text-foreground",
                      record.kind === "online_block" &&
                        "border-dashed opacity-70",
                    )}
                    style={{
                      top: (minute(startsAt) / 30) * ROW_HEIGHT,
                      height: Math.max(
                        24,
                        ((minute(endsAt) - minute(startsAt)) / 30) * ROW_HEIGHT,
                      ),
                    }}
                  >
                    <span className="font-medium tabular-nums">
                      {startsAt}–{endsAt}
                    </span>
                    <span>
                      {intervalKindLabels[String(record.kind)] ?? "Интервал"}
                    </span>
                    {record.note ? (
                      <span className="truncate">{String(record.note)}</span>
                    ) : null}
                  </button>
                ),
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
