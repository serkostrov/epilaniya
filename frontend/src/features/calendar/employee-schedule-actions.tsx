"use client";

import { useState } from "react";
import useSWR from "swr";
import { Temporal } from "@js-temporal/polyfill";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { DatePicker } from "@/components/shared/date-time-picker";
import { Field, FieldLabel } from "@/components/ui/field";
import { EmployeeScheduleDialog } from "./employee-schedule-dialog";
import { EmployeeScheduleRemovalDialog } from "./employee-schedule-removal-dialog";
import { EmployeeScheduleDays } from "./employee-schedule-days";
import { loadScheduleIntervals } from "./employee-schedule-loader";
import {
  intervalsForDay,
  scheduleContextKey,
  schedulePeriod,
  scheduleRemoval,
  scheduleBreakRemoval,
  type ScheduleContext,
  type ScheduleRemovalRequest,
} from "./employee-schedule-model";

export type EmployeeScheduleAction =
  | "edit-day"
  | "add-break"
  | "remove-day"
  | "add-days"
  | "remove-days"
  | "online-time";
export type EmployeeScheduleActionsProps = {
  employeeId: string;
  employeeName?: string;
  branchId: string;
  date: string;
  action: EmployeeScheduleAction;
  onSaved?: () => void;
  onClose: () => void;
};

/** Calendar headers and the employee workspace share the same command forms. */
export function EmployeeScheduleActions(props: EmployeeScheduleActionsProps) {
  const workspace = useWorkspace();
  const branch = workspace.branches.find(
    (item) => item.recordID === props.branchId,
  );
  const allowed =
    !!branch &&
    workspace.schema.permissions.actions.includes("WF-04") &&
    workspace.schema.permissions.operations?.includes("work_interval") ===
      true &&
    (!workspace.schema.permissions.readableModules ||
      workspace.schema.permissions.readableModules.includes("work_intervals"));
  if (!allowed || !branch)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) props.onClose();
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Расписание недоступно</DialogTitle>
          </DialogHeader>
          <ErrorState error="У вашей роли нет права изменять расписание этого филиала." />
          <DialogFooter>
            <Button onClick={props.onClose}>Закрыть</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  const context: ScheduleContext = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    branchId: props.branchId,
    employeeId: props.employeeId,
    timeZone: String(branch.timezone ?? workspace.timeZone),
  };
  return (
    <ScheduleActionsContent
      key={`${scheduleContextKey(context)}:${JSON.stringify([workspace.schema.actor, workspace.schema.permissions])}:${props.action}:${props.date}`}
      {...props}
      context={context}
    />
  );
}

function ScheduleActionsContent({
  context,
  date,
  action,
  employeeName,
  onSaved,
  onClose,
}: EmployeeScheduleActionsProps & { context: ScheduleContext }) {
  const [chosenDate, setChosenDate] = useState(date);
  const [selectedDays, setSelectedDays] = useState<string[]>(
    action === "remove-days" ? [] : [date],
  );
  const [selection, setSelection] = useState<
    | {
        kind: "edit";
        existing?: RecordData;
        days: string[];
        initialKind?: "work" | "break";
      }
    | { kind: "remove"; request: ScheduleRemovalRequest; isBreak?: boolean }
    | null
  >(null);
  const [error, setError] = useState("");
  const range = schedulePeriod(chosenDate, context.timeZone, "month");
  const scope = `${scheduleContextKey(context)}:${range.from}:${range.to}`;
  const intervals = useSWR(
    ["add-days", "add-break"].includes(action)
      ? null
      : ["employee-schedule-actions", scope],
    () =>
      loadScheduleIntervals(
        context.networkId,
        context.branchId,
        range.from,
        range.to,
        context.employeeId,
      ),
    { keepPreviousData: false },
  );
  const refresh = () => {
    void intervals.mutate();
    onSaved?.();
  };
  const removeBreak = (record: RecordData) => {
    try {
      setSelection({
        kind: "remove",
        request: scheduleBreakRemoval(context, record),
        isBreak: true,
      });
      setError("");
    } catch (failure) {
      setError((failure as Error).message);
      refresh();
    }
  };
  if (action === "add-days" || action === "add-break")
    return (
      <EmployeeScheduleDialog
        context={context}
        days={[date]}
        {...(action === "add-days"
          ? { daySelection: { date } }
          : { initialKind: "break" as const })}
        onClose={onClose}
        onRefresh={refresh}
        onSaved={refresh}
      />
    );
  if (selection?.kind === "edit")
    return (
      <EmployeeScheduleDialog
        context={context}
        existing={selection.existing}
        days={selection.days}
        initialKind={selection.initialKind}
        {...(action === "online-time"
          ? { fixedKind: "online_block" as const }
          : {})}
        onClose={() => setSelection(null)}
        onRefresh={() => void intervals.mutate()}
        onSaved={refresh}
        onRemoveBreak={removeBreak}
      />
    );
  if (selection?.kind === "remove")
    return (
      <EmployeeScheduleRemovalDialog
        context={context}
        request={selection.request}
        isBreak={selection.isBreak}
        onClose={selection.isBreak ? () => setSelection(null) : onClose}
        onRefresh={() => void intervals.mutate()}
        onSaved={refresh}
        {...(selection.isBreak
          ? { title: "Удалить перерыв?", intervalLabel: "Перерывов" }
          : action === "online-time"
            ? {
                title: "Открыть время для онлайн-записи?",
                intervalLabel: "Закрытых интервалов",
              }
            : {})}
      />
    );
  let removal: ScheduleRemovalRequest | undefined;
  let removalError = "";
  if (action === "remove-day" && intervals.data) {
    try {
      removal = scheduleRemoval(context, [chosenDate], intervals.data);
    } catch (failure) {
      removalError = (failure as Error).message;
    }
  }
  if (removal)
    return (
      <EmployeeScheduleRemovalDialog
        context={context}
        request={removal}
        onClose={onClose}
        onRefresh={() => void intervals.mutate()}
        onSaved={refresh}
      />
    );
  const dayRecords = intervals.data
    ? intervalsForDay(intervals.data, chosenDate, context)
    : [];
  const workDays = range.days.filter((day) =>
    intervalsForDay(intervals.data ?? [], day, context).some(
      ({ record }) => record.kind === "work",
    ),
  );
  const titles = {
    "edit-day": "Рабочий день и перерывы",
    "add-break": "Добавить перерыв",
    "remove-day": "Отменить рабочий день",
    "remove-days": "Удалить рабочие дни",
    "online-time": "Доступность онлайн-записи",
    "add-days": "Добавить рабочие дни",
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>{titles[action]}</DialogTitle>
          {employeeName ? (
            <p className="text-sm text-muted-foreground">{employeeName}</p>
          ) : null}
        </DialogHeader>
        {intervals.error ? (
          <ErrorState
            error={intervals.error.message}
            onRetry={() => void intervals.mutate()}
          />
        ) : !intervals.data ? (
          <LoadingState />
        ) : (
          <>
            {action === "remove-days" ? (
              <EmployeeScheduleDays
                value={selectedDays}
                onChange={setSelectedDays}
                date={chosenDate}
                timeZone={context.timeZone}
                availableDays={workDays}
                onMonthChange={(month) => {
                  setChosenDate(month);
                  setSelectedDays([]);
                  setError("");
                }}
              />
            ) : (
              <Field>
                <FieldLabel>День</FieldLabel>
                <DatePicker
                  aria-label="День расписания"
                  required
                  value={chosenDate}
                  onChange={(day) => {
                    if (day) {
                      setChosenDate(day);
                      setError("");
                    }
                  }}
                  timeZone={context.timeZone}
                />
              </Field>
            )}
            {action === "edit-day" || action === "online-time" ? (
              <div className="flex flex-col gap-2">
                {dayRecords
                  .filter(({ record }) =>
                    action === "online-time"
                      ? record.kind === "online_block"
                      : ["work", "break"].includes(String(record.kind)),
                  )
                  .map(({ record, startsAt, endsAt }) => (
                    <div
                      key={record.recordID}
                      role="group"
                      aria-label={`${record.kind === "break" ? "Перерыв" : action === "online-time" ? "Онлайн-запись закрыта" : "Рабочее время"} ${startsAt}–${endsAt}`}
                      className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2"
                    >
                      <span
                        aria-disabled={action === "online-time" || undefined}
                        className="mr-auto tabular-nums"
                      >
                        <span className="block text-xs text-muted-foreground">
                          {record.kind === "break"
                            ? "Перерыв"
                            : action === "online-time"
                              ? "Онлайн-запись закрыта"
                              : "Рабочее время"}
                        </span>
                        {startsAt}–{endsAt}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setSelection({
                            kind: "edit",
                            existing: record,
                            days: [
                              Temporal.Instant.from(String(record.starts_at))
                                .toZonedDateTimeISO(context.timeZone)
                                .toPlainDate()
                                .toString(),
                            ],
                          })
                        }
                      >
                        Изменить
                      </Button>
                      {record.kind === "break" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => removeBreak(record)}
                        >
                          Удалить перерыв
                        </Button>
                      ) : null}
                      {action === "online-time" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setSelection({
                              kind: "remove",
                              request: {
                                mode: "work_interval_delete",
                                networkId: context.networkId,
                                branchId: context.branchId,
                                employeeId: context.employeeId,
                                intervals: [
                                  {
                                    intervalId: record.recordID,
                                    expectedRevision: record.revision,
                                  },
                                ],
                              },
                            })
                          }
                        >
                          Открыть
                        </Button>
                      ) : null}
                    </div>
                  ))}
                <Button
                  variant="outline"
                  onClick={() =>
                    setSelection({ kind: "edit", days: [chosenDate] })
                  }
                >
                  {action === "online-time"
                    ? "Закрыть время"
                    : "Добавить рабочее время"}
                </Button>
                {action === "edit-day" ? (
                  <Button
                    variant="outline"
                    onClick={() =>
                      setSelection({
                        kind: "edit",
                        days: [chosenDate],
                        initialKind: "break",
                      })
                    }
                  >
                    Добавить перерыв
                  </Button>
                ) : null}
              </div>
            ) : null}
            {removalError || error ? (
              <ErrorState error={removalError || error} />
            ) : null}
          </>
        )}
        <DialogFooter>
          {action === "edit-day" &&
          dayRecords.some(({ record }) => record.kind === "work") ? (
            <Button
              variant="destructive"
              onClick={() => {
                try {
                  setSelection({
                    kind: "remove",
                    request: scheduleRemoval(
                      context,
                      [chosenDate],
                      intervals.data!,
                    ),
                  });
                  setError("");
                } catch (failure) {
                  setError((failure as Error).message);
                }
              }}
            >
              Отменить рабочий день
            </Button>
          ) : null}
          <Button variant="outline" onClick={onClose}>
            Закрыть
          </Button>
          {action === "remove-days" ? (
            <Button
              variant="destructive"
              disabled={
                !intervals.data || !selectedDays.length || !!intervals.error
              }
              onClick={() => {
                try {
                  setSelection({
                    kind: "remove",
                    request: scheduleRemoval(
                      context,
                      selectedDays,
                      intervals.data!,
                    ),
                  });
                  setError("");
                } catch (failure) {
                  setError((failure as Error).message);
                }
              }}
            >
              Удалить дни
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
