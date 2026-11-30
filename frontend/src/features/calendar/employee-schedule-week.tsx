"use client";

import { EmployeeScheduleTimeGrid } from "./employee-schedule-time-grid";

import { ChevronLeft, ChevronRight, Plus, Trash2 } from "lucide-react";
import type { RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { type ScheduleContext } from "./employee-schedule-model";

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
  onSelectTime?: (day: string, startTime: string, endTime: string) => void;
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
          <Button className="ml-auto" onClick={props.onAdd}>
            <Plus aria-hidden="true" data-icon="inline-start" />
            Добавить рабочие дни
          </Button>
        ) : null}
        {canEdit && props.onRemoveDays ? (
          <Button
            variant="outline"
            onClick={() => props.onRemoveDays?.(selectedDays, intervals)}
          >
            <Trash2 aria-hidden="true" data-icon="inline-start" />
            Удалить рабочие дни
          </Button>
        ) : null}
      </div>
      <EmployeeScheduleTimeGrid {...props} />
    </section>
  );
}
