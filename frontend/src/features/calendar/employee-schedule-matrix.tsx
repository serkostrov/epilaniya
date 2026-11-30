"use client";

import { Plus, MoreHorizontal } from "lucide-react";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  intervalsForDay,
  type ScheduleContext,
} from "./employee-schedule-model";
import type { EmployeeScheduleAction } from "./employee-schedule-actions";

export function EmployeeScheduleMatrix({
  context,
  employees,
  intervals,
  days,
  canEdit,
  onAction,
  onEmployee,
}: {
  context: Omit<ScheduleContext, "employeeId">;
  employees: RecordData[];
  intervals: RecordData[];
  days: string[];
  canEdit: boolean;
  onAction: (
    employeeId: string,
    date: string,
    action: EmployeeScheduleAction,
  ) => void;
  onEmployee: (employee: RecordData) => void;
}) {
  const byEmployee = new Map<string, RecordData[]>();
  for (const interval of intervals) {
    if (typeof interval.employee_id !== "string") continue;
    const entries = byEmployee.get(interval.employee_id) ?? [];
    entries.push(interval);
    byEmployee.set(interval.employee_id, entries);
  }
  const dayLabel = (day: string) =>
    new Intl.DateTimeFormat("ru-RU", {
      timeZone: "UTC",
      day: "numeric",
      weekday: "short",
    }).format(new Date(`${day}T12:00:00Z`));
  return (
    <div
      className="rounded-xl border [&>[data-slot=table-container]]:max-h-[calc(100dvh-260px)] [&>[data-slot=table-container]]:overflow-auto"
      aria-label="Рабочее расписание сотрудников"
    >
      <Table className="w-max min-w-full">
        <TableHeader className="sticky top-0 z-20 bg-background">
          <TableRow>
            <TableHead className="sticky left-0 z-30 min-w-56 bg-background">
              Сотрудник
            </TableHead>
            {days.map((day) => (
              <TableHead key={day} className="min-w-24 text-center">
                {dayLabel(day)}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {employees.map((employee) => (
            <TableRow key={employee.recordID}>
              <TableCell className="sticky left-0 z-10 bg-background">
                <div className="flex items-center gap-2">
                  <Button
                    variant="ghost"
                    className="h-auto min-h-10 max-w-52 justify-start whitespace-normal text-left"
                    onClick={() => onEmployee(employee)}
                  >
                    {recordLabel(employee)}
                    {employee.status !== "active" ? (
                      <span className="ml-2 text-xs text-muted-foreground">
                        Неактивен
                      </span>
                    ) : null}
                  </Button>
                  {canEdit ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Расписание: ${recordLabel(employee)}`}
                        >
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent>
                        <DropdownMenuGroup>
                          <DropdownMenuItem
                            onSelect={() =>
                              onAction(employee.recordID, days[0], "add-days")
                            }
                          >
                            Добавить рабочие дни
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() =>
                              onAction(
                                employee.recordID,
                                days[0],
                                "remove-days",
                              )
                            }
                          >
                            Удалить рабочие дни
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() =>
                              onAction(
                                employee.recordID,
                                days[0],
                                "online-time",
                              )
                            }
                          >
                            Онлайн-запись
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              </TableCell>
              {days.map((day) => {
                const rows = intervalsForDay(
                  byEmployee.get(employee.recordID) ?? [],
                  day,
                  { ...context, employeeId: employee.recordID },
                );
                const work = rows.filter(
                    ({ record }) => record.kind === "work",
                  ),
                  breaks = rows.filter(({ record }) => record.kind === "break");
                const blocked = rows.some(
                  ({ record }) => record.kind === "online_block",
                );
                return (
                  <TableCell key={day} className="p-0 align-top">
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() =>
                        onAction(employee.recordID, day, "edit-day")
                      }
                      className="group flex min-h-24 w-full flex-col items-center justify-center gap-1 border-l px-2 py-3 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default disabled:hover:bg-transparent"
                      aria-label={`${recordLabel(employee)}, ${day}: рабочий день и перерывы`}
                    >
                      {work.map(({ record, startsAt, endsAt }) => (
                        <span
                          key={record.recordID}
                          className="whitespace-nowrap font-medium tabular-nums"
                        >
                          {startsAt}–{endsAt}
                        </span>
                      ))}
                      {breaks.map(({ record, startsAt, endsAt }) => (
                        <span
                          key={record.recordID}
                          className="whitespace-nowrap tabular-nums text-muted-foreground"
                        >
                          Перерыв {startsAt}–{endsAt}
                        </span>
                      ))}
                      {blocked ? (
                        <span className="text-muted-foreground">
                          Онлайн закрыто
                        </span>
                      ) : null}
                      {!work.length && canEdit ? (
                        <Plus
                          aria-hidden="true"
                          className="size-4 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                        />
                      ) : null}
                      {!work.length && !canEdit ? (
                        <span aria-label="Нерабочий день">—</span>
                      ) : null}
                    </button>
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
