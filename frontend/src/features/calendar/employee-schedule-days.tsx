"use client";

import { useRef, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

/** Multi-date selection is presentation only; every saved interval has its own command. */
export function EmployeeScheduleDays({
  value,
  onChange,
  date,
  timeZone,
  disabled,
  availableDays,
  onMonthChange,
}: {
  value: string[];
  onChange: (days: string[]) => void;
  date: string;
  timeZone: string;
  disabled?: boolean;
  availableDays?: string[];
  onMonthChange?: (month: string) => void;
}) {
  const [month, setMonth] = useState(() =>
    Temporal.PlainDate.from(date).with({ day: 1 }),
  );
  const cells = useRef(new Map<string, HTMLButtonElement>());
  const first = month.subtract({ days: month.dayOfWeek - 1 });
  const count = Math.ceil((month.daysInMonth + month.dayOfWeek - 1) / 7) * 7;
  const days = Array.from({ length: count }, (_, index) =>
    first.add({ days: index }),
  );
  const available = availableDays ? new Set(availableDays) : undefined;
  const selected = new Set(value);
  const today = Temporal.Now.plainDateISO(timeZone);
  const changeMonth = (next: Temporal.PlainDate) => {
    setMonth(next);
    onMonthChange?.(next.toString());
  };
  const toggle = (day: string) => {
    const next = new Set(value);
    if (next.has(day)) next.delete(day);
    else next.add(day);
    onChange([...next].sort());
  };
  return (
    <section
      className="flex min-w-0 flex-col gap-2"
      aria-label="Выбор рабочих дней"
    >
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={disabled}
          aria-label="Предыдущий месяц"
          onClick={() => changeMonth(month.subtract({ months: 1 }))}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <span className="text-sm font-medium" aria-live="polite">
          {month.toLocaleString("ru-RU", { month: "long", year: "numeric" })}
        </span>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={disabled}
          aria-label="Следующий месяц"
          onClick={() => changeMonth(month.add({ months: 1 }))}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      <div
        className="grid grid-cols-7 gap-1"
        role="group"
        aria-label="Дни месяца"
      >
        {weekdays.map((label, index) => (
          <Button
            key={label}
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={`Выбрать все: ${label}`}
            onClick={() => {
              const matching = days
                .filter(
                  (day) =>
                    day.month === month.month &&
                    day.dayOfWeek === index + 1 &&
                    (!available || available.has(day.toString())),
                )
                .map(String);
              const all = matching.every((day) => selected.has(day));
              const next = new Set(value);
              for (const day of matching)
                if (all) next.delete(day);
                else next.add(day);
              onChange([...next].sort());
            }}
          >
            {label}
          </Button>
        ))}
        {days.map((day) => (
          <Button
            key={day.toString()}
            type="button"
            size="sm"
            variant={selected.has(day.toString()) ? "default" : "ghost"}
            ref={(element) => {
              if (element) cells.current.set(day.toString(), element);
              else cells.current.delete(day.toString());
            }}
            disabled={
              disabled || (!!available && !available.has(day.toString()))
            }
            aria-label={day.toLocaleString("ru-RU", { dateStyle: "full" })}
            aria-pressed={selected.has(day.toString())}
            aria-current={day.equals(today) ? "date" : undefined}
            className={cn(
              "h-10 px-0",
              day.month !== month.month && "opacity-40",
            )}
            onClick={() => toggle(day.toString())}
            onKeyDown={(event) => {
              const delta: Record<string, number> = {
                ArrowLeft: -1,
                ArrowRight: 1,
                ArrowUp: -7,
                ArrowDown: 7,
              };
              if (delta[event.key] === undefined) return;
              event.preventDefault();
              const next = day.add({ days: delta[event.key] });
              if (next.month !== month.month || next.year !== month.year)
                changeMonth(next.with({ day: 1 }));
              requestAnimationFrame(() =>
                cells.current.get(next.toString())?.focus(),
              );
            }}
          >
            {day.day}
          </Button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm" role="status">
          Выбрано дней: {value.length}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled || !value.length}
          onClick={() => onChange([])}
        >
          Снять выбор
        </Button>
      </div>
    </section>
  );
}
