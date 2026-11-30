"use client";

import { ChevronLeft, ChevronRight, Plus, Trash2 } from "lucide-react";
import type { RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  intervalKindLabels,
  intervalsForDay,
  type ScheduleContext,
} from "./employee-schedule-model";

export type EmployeeScheduleWeekProps = {
  context: ScheduleContext;
  days: string[];
  intervals: RecordData[];
  selectedDays: string[];
  onSelectedDaysChange: (days: string[]) => void;
  onNavigate: (days: number) => void;
  onToday: () => void;
  onAdd: () => void;
  onEdit: (record: RecordData) => void;
  canEdit: boolean;
  /** Wire only after a command-backed, versioned removal contract exists. */
  onRemoveDays?: (days: string[], intervals: RecordData[]) => void;
};
export function EmployeeScheduleWeek(props: EmployeeScheduleWeekProps) {
  const { context, days, intervals, selectedDays, canEdit } = props;
  const label = (day: string) =>
    new Intl.DateTimeFormat("ru-RU", {
      timeZone: "UTC",
      day: "numeric",
      month: "short",
    }).format(new Date(`${day}T12:00:00Z`));
  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      aria-label="Расписание сотрудника"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          aria-label="Предыдущая неделя"
          onClick={() => props.onNavigate(-7)}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button variant="outline" onClick={props.onToday}>
          Сегодня
        </Button>
        <Button
          variant="outline"
          size="icon"
          aria-label="Следующая неделя"
          onClick={() => props.onNavigate(7)}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
        <span className="text-sm font-medium" aria-live="polite">
          {label(days[0])} — {label(days[6])}
        </span>
        {canEdit ? (
          <Button
            className="ml-auto"
            disabled={!selectedDays.length}
            onClick={props.onAdd}
          >
            <Plus aria-hidden="true" data-icon="inline-start" />
            Добавить интервал
            {selectedDays.length ? ` (${selectedDays.length})` : ""}
          </Button>
        ) : null}
        {canEdit && props.onRemoveDays ? (
          <Button
            variant="outline"
            disabled={!selectedDays.length}
            onClick={() => props.onRemoveDays?.(selectedDays, intervals)}
          >
            <Trash2 aria-hidden="true" data-icon="inline-start" />
            Удалить рабочие дни
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-7">
        {days.map((day) => {
          const rows = intervalsForDay(intervals, day, context);
          const weekday = new Intl.DateTimeFormat("ru-RU", {
            timeZone: "UTC",
            weekday: "long",
          }).format(new Date(`${day}T12:00:00Z`));
          return (
            <article
              key={day}
              className="flex min-w-0 flex-col gap-3 rounded-xl border p-3"
            >
              <label className="flex cursor-pointer items-center gap-2">
                {canEdit ? (
                  <Checkbox
                    aria-label={`Выбрать ${label(day)}`}
                    checked={selectedDays.includes(day)}
                    onCheckedChange={(checked) =>
                      props.onSelectedDaysChange(
                        checked === true
                          ? [...new Set([...selectedDays, day])]
                          : selectedDays.filter((value) => value !== day),
                      )
                    }
                  />
                ) : null}
                <span className="min-w-0">
                  <span className="block break-words text-xs text-muted-foreground">
                    {weekday}
                  </span>
                  <span className="font-medium">{label(day)}</span>
                </span>
              </label>
              {rows.length ? (
                rows.map(({ record, startsAt, endsAt }) => (
                  <div
                    key={record.recordID}
                    className="flex flex-col gap-2 rounded-lg border p-2"
                  >
                    <Badge
                      variant={record.kind === "work" ? "secondary" : "outline"}
                    >
                      {intervalKindLabels[String(record.kind)] ?? "Интервал"}
                    </Badge>
                    <span className="text-sm font-medium tabular-nums">
                      {startsAt}–{endsAt}
                    </span>
                    {record.note ? (
                      <span className="break-words text-xs text-muted-foreground">
                        {String(record.note)}
                      </span>
                    ) : null}
                    {canEdit ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => props.onEdit(record)}
                      >
                        Изменить
                      </Button>
                    ) : null}
                  </div>
                ))
              ) : (
                <span className="text-sm text-muted-foreground">
                  Нет интервалов
                </span>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
