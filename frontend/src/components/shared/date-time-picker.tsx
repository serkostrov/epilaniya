"use client";
import { useEffect, useId, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { CalendarDays, ChevronLeft, ChevronRight, Clock3 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  pickerDateValue,
  pickerTimeValue,
  validPickerTime,
} from "./date-time-picker-model";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const months = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
];
function dayOf(value: string, zone: string) {
  try {
    return Temporal.PlainDate.from(value.split("T")[0]);
  } catch {
    return Temporal.Now.plainDateISO(zone);
  }
}
function dateLabel(value: string) {
  const [date = "", time = ""] = value.split("T");
  if (!date) return "Выбрать дату и время";
  const [year, month, day] = date.split("-");
  return `${day}.${month}.${year}${time ? ` · ${time}` : ""}`;
}
type PickerProps = {
  id?: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  className?: string;
  timeZone?: string;
  precision?: "minute" | "second" | "preserve";
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
};
export function DateTimePicker(props: PickerProps) {
  return <Picker {...props} mode="datetime" />;
}
export function DatePicker(props: PickerProps) {
  return <Picker {...props} mode="date" />;
}
export function BirthDatePicker(props: PickerProps) {
  const currentYear = Temporal.Now.plainDateISO(props.timeZone ?? "UTC").year;
  return (
    <Picker
      {...props}
      mode="date"
      yearRange={{ from: 1900, to: currentYear }}
    />
  );
}
export function TimePicker(props: PickerProps & { allowEndOfDay?: boolean }) {
  return <Picker {...props} mode="time" />;
}
function ManualTime({
  value,
  onChange,
  seconds,
  allowEndOfDay,
}: {
  value: string;
  onChange: (value: string) => void;
  seconds: boolean;
  allowEndOfDay: boolean;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Input
      aria-label="Время вручную"
      inputMode="numeric"
      autoComplete="off"
      placeholder={seconds ? "ЧЧ:ММ:СС" : "ЧЧ:ММ"}
      value={draft}
      maxLength={seconds ? 12 : 5}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        if (validPickerTime(next, allowEndOfDay)) onChange(next);
      }}
      onBlur={() => {
        if (!validPickerTime(draft, allowEndOfDay)) setDraft(value);
      }}
    />
  );
}
function Picker({
  id: suppliedId,
  name,
  value,
  onChange,
  disabled,
  readOnly,
  required,
  className,
  timeZone = "UTC",
  mode,
  yearRange,
  precision = "preserve",
  allowEndOfDay = false,
  "aria-label": ariaLabel,
  "aria-invalid": invalid,
  "aria-describedby": describedBy,
}: PickerProps & {
  mode: "date" | "time" | "datetime";
  yearRange?: { from: number; to: number };
  allowEndOfDay?: boolean;
}) {
  const generatedId = useId(),
    id = suppliedId ?? generatedId;
  const [open, setOpen] = useState(false);
  const [editingSeconds, setEditingSeconds] = useState(false);
  const [month, setMonth] = useState(() =>
    dayOf(value, timeZone).with({ day: 1 }),
  );
  const [date = "", dateTime = ""] = value.split("T");
  const time = mode === "time" ? value : dateTime;
  const seconds =
    precision === "second" ||
    (precision === "preserve" && (editingSeconds || time.length > 5));
  const timeSuffix = seconds ? time.slice(5) || ":00" : "";
  const [hour = "09", minute = "00"] = (time || "09:00").split(":");
  const today = Temporal.Now.plainDateISO(timeZone);
  const firstYear = Math.min(month.year - 10, yearRange?.from ?? month.year);
  const lastYear = Math.max(month.year + 10, yearRange?.to ?? month.year);
  const first = month.subtract({ days: month.dayOfWeek - 1 });
  const days = Array.from({ length: 42 }, (_, index) =>
    first.add({ days: index }),
  );
  const setDate = (chosen: Temporal.PlainDate) =>
    onChange(pickerDateValue(value, chosen.toString(), mode));
  const setTime = (newTime: string) =>
    onChange(pickerTimeValue(value, newTime, today.toString(), mode));
  return (
    <>
      {name ? <input type="hidden" name={name} value={value} /> : null}
      <Popover
        open={open && !disabled && !readOnly}
        onOpenChange={(next) => {
          if (disabled || readOnly) return;
          if (next) {
            setMonth(dayOf(value, timeZone).with({ day: 1 }));
            setEditingSeconds(time.length > 5);
          }
          setOpen(next);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            className={cn(
              "h-11 w-full min-w-0 justify-start gap-2 px-3 font-normal",
              className,
            )}
            disabled={disabled || readOnly}
            aria-label={ariaLabel}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            aria-description={required ? "Обязательное поле" : undefined}
            data-required={required || undefined}
          >
            {mode === "time" ? (
              <Clock3 aria-hidden="true" />
            ) : (
              <CalendarDays aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">
              {mode === "time"
                ? value || "Выбрать время"
                : mode === "date"
                  ? value
                    ? dateLabel(value)
                    : "Выбрать дату"
                  : dateLabel(value)}
            </span>
            {mode === "datetime" ? (
              <Clock3
                className="ml-auto size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={16}
          style={{
            maxHeight:
              "min(32rem, var(--radix-popover-content-available-height, calc(100dvh - 2rem)))",
          }}
          className="w-[min(21rem,calc(100vw-2rem))] max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain p-3"
          aria-label={
            mode === "time"
              ? "Выбор времени"
              : mode === "date"
                ? "Выбор даты"
                : "Выбор даты и времени"
          }
        >
          {mode !== "time" ? (
            <>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Предыдущий месяц"
                  onClick={() => setMonth(month.subtract({ months: 1 }))}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <NativeSelect
                  aria-label="Месяц"
                  value={String(month.month)}
                  onChange={(event) =>
                    setMonth(month.with({ month: Number(event.target.value) }))
                  }
                >
                  {months.map((name, index) => (
                    <option key={name} value={index + 1}>
                      {name}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  aria-label="Год"
                  value={String(month.year)}
                  onChange={(event) =>
                    setMonth(month.with({ year: Number(event.target.value) }))
                  }
                >
                  {Array.from(
                    { length: lastYear - firstYear + 1 },
                    (_, index) => firstYear + index,
                  ).map((year) => (
                    <option key={year} value={year}>
                      {year}
                    </option>
                  ))}
                </NativeSelect>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Следующий месяц"
                  onClick={() => setMonth(month.add({ months: 1 }))}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
              <div
                className="grid grid-cols-7 gap-1"
                role="group"
                aria-label="Календарь"
              >
                {weekdays.map((day) => (
                  <span
                    key={day}
                    className="py-1 text-center text-xs text-muted-foreground"
                  >
                    {day}
                  </span>
                ))}
                {days.map((day) => (
                  <Button
                    key={day.toString()}
                    type="button"
                    size="sm"
                    variant={date === day.toString() ? "default" : "ghost"}
                    className={`h-9 px-0 ${day.month !== month.month ? "text-muted-foreground" : ""}`}
                    data-date={day.toString()}
                    aria-label={day.toLocaleString("ru-RU", {
                      dateStyle: "full",
                    })}
                    aria-pressed={date === day.toString()}
                    aria-current={day.equals(today) ? "date" : undefined}
                    onClick={() => setDate(day)}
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
                      if (
                        next.month !== month.month ||
                        next.year !== month.year
                      )
                        setMonth(next.with({ day: 1 }));
                      const container =
                        event.currentTarget.closest('[role="group"]');
                      requestAnimationFrame(() =>
                        container
                          ?.querySelector<HTMLButtonElement>(
                            `[data-date="${next}"]`,
                          )
                          ?.focus(),
                      );
                    }}
                  >
                    {day.day}
                  </Button>
                ))}
              </div>
            </>
          ) : null}
          {mode !== "date" ? (
            <>
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 border-t pt-3">
                <NativeSelect
                  aria-label="Часы"
                  value={hour}
                  onChange={(event) =>
                    setTime(
                      event.target.value === "24"
                        ? "24:00"
                        : `${event.target.value}:${minute.slice(0, 2)}${timeSuffix}`,
                    )
                  }
                >
                  {Array.from({ length: allowEndOfDay ? 25 : 24 }, (_, h) =>
                    String(h).padStart(2, "0"),
                  ).map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </NativeSelect>
                <span aria-hidden="true">:</span>
                <NativeSelect
                  aria-label="Минуты"
                  value={minute.slice(0, 2)}
                  disabled={hour === "24"}
                  onChange={(event) =>
                    setTime(`${hour}:${event.target.value}${timeSuffix}`)
                  }
                >
                  {Array.from({ length: 60 }, (_, m) =>
                    String(m).padStart(2, "0"),
                  ).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <ManualTime
                value={time}
                onChange={setTime}
                seconds={seconds}
                allowEndOfDay={allowEndOfDay}
              />
            </>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
            {mode !== "time" ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDate(today);
                  setMonth(today.with({ day: 1 }));
                }}
              >
                Сегодня
              </Button>
            ) : null}
            {!required ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onChange("");
                  setOpen(false);
                }}
              >
                Очистить
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              onClick={() => {
                if (mode !== "date" && !time)
                  setTime(`${hour}:${minute.slice(0, 2)}${timeSuffix}`);
                setOpen(false);
              }}
            >
              Готово
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}
