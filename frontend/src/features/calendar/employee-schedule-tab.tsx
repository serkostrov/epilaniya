"use client";

import { readScheduleIntent } from "./employee-schedule-intent";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { Temporal } from "@js-temporal/polyfill";
import { Button } from "@/components/ui/button";
import { type Intent } from "@/features/commands/intent";
import { fetcher, recordPath } from "@/lib/api";
import type { RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { LoadingState, ErrorState } from "@/components/shared/async-state";
import { EmployeeScheduleWeek } from "./employee-schedule-week";
import { EmployeeScheduleRemovalDialog } from "./employee-schedule-removal-dialog";
import { EmployeeScheduleDialog } from "./employee-schedule-dialog";
import {
  EmployeeScheduleActions,
  type EmployeeScheduleAction,
} from "./employee-schedule-actions";
import {
  scheduleBreakRemoval,
  scheduleContextKey,
  scheduleWeek,
  type ScheduleIntervalRequest,
  type ScheduleRemovalRequest,
  type ScheduleContext,
} from "./employee-schedule-model";

export type EmployeeScheduleTabProps = {
  employeeId: string;
  branchId: string;
  /** Optional owner hook to refresh employee details after a confirmed write. */
  onSaved?: () => void;
  initialDate?: string;
};
/** The explicit branch must be present in the current live workspace permissions. */
export function EmployeeScheduleTab({
  employeeId,
  branchId,
  onSaved,
  initialDate,
}: EmployeeScheduleTabProps) {
  const workspace = useWorkspace();
  const branch = workspace.branches.find((item) => item.recordID === branchId);
  if (!branch)
    return (
      <ErrorState
        title="Выберите филиал"
        error="Расписание доступно в разрешённых филиалах сотрудника."
      />
    );
  const context: ScheduleContext = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    employeeId,
    branchId,
    timeZone: String(branch.timezone ?? workspace.timeZone),
  };
  const readable = workspace.schema.permissions.readableModules;
  if (readable && !readable.includes("work_intervals"))
    return (
      <ErrorState
        title="Расписание недоступно"
        error="У вашей роли нет доступа к расписанию сотрудника."
      />
    );
  const canEdit =
    workspace.schema.permissions.actions.includes("WF-04") &&
    workspace.schema.permissions.operations?.includes("work_interval") ===
      true &&
    workspace.schema.workflows.some(
      (flow) =>
        flow.code === "WF-04" &&
        JSON.stringify(flow.inputSchema).includes('"work_interval"'),
    );
  return (
    <ScheduleContent
      key={`${scheduleContextKey(context)}:${JSON.stringify([workspace.schema.actor, workspace.schema.permissions])}`}
      context={context}
      canEdit={canEdit}
      onSaved={onSaved}
      initialDate={initialDate}
    />
  );
}
function ScheduleContent({
  context,
  canEdit,
  onSaved,
  initialDate,
}: {
  context: ScheduleContext;
  canEdit: boolean;
  onSaved?: () => void;
  initialDate?: string;
}) {
  const [date, setDate] = useState(
    () => initialDate ?? Temporal.Now.plainDateISO(context.timeZone).toString(),
  );
  const week = scheduleWeek(date, context.timeZone);
  return (
    <ScheduleWeekContent
      key={week.from}
      context={context}
      week={week}
      canEdit={canEdit}
      onDateChange={setDate}
      onSaved={onSaved}
    />
  );
}
function ScheduleWeekContent({
  context,
  week,
  canEdit,
  onDateChange,
  onSaved,
}: {
  context: ScheduleContext;
  week: ReturnType<typeof scheduleWeek>;
  canEdit: boolean;
  onDateChange: (date: string) => void;
  onSaved?: () => void;
}) {
  const [selectedDays, setSelectedDays] = useState<string[]>([]);
  const [action, setAction] = useState<EmployeeScheduleAction | null>(null);
  const [removalError, setRemovalError] = useState("");
  const [removing, setRemoving] = useState<{
    request: ScheduleRemovalRequest;
    isBreak: boolean;
  } | null>(null);
  const [editing, setEditing] = useState<{
    days: string[];
    existing?: RecordData;
    restoreRequest?: ScheduleIntervalRequest;
    initialTime?: { startTime: string; endTime: string };
    fixedKind?: "online_block";
  } | null>(null);
  const [savedOperation, setSavedOperation] = useState<Intent | null>(null);
  useEffect(() => {
    try {
      const saved = readScheduleIntent(sessionStorage, {
        userId: context.userId,
        networkId: context.networkId,
        code: "WF-04",
      });
      setSavedOperation(
        saved?.state === "unknown" &&
          saved.request.employeeId === context.employeeId &&
          saved.request.branchId === context.branchId
          ? saved
          : null,
      );
    } catch {
      setSavedOperation(null);
    }
  }, [context, editing, removing]);
  // Include overnight intervals starting before Monday, then clip them per local day.
  const path = recordPath("work_intervals", context.networkId, {
    "filter.employee_id": context.employeeId,
    "filter.branch_id": context.branchId,
    "from.ends_at": week.from,
    "to.starts_at": week.to,
    limit: 500,
    sort: "starts_at",
  });
  const readScope = JSON.stringify([
    scheduleContextKey(context),
    week.from,
    week.to,
  ]);
  const result = useSWR<RecordPage>(
    [readScope, path],
    ([, url]: readonly [string, string]) => fetcher(url),
    { keepPreviousData: false },
  );
  if (result.error)
    return (
      <ErrorState
        error={result.error.message}
        onRetry={() => {
          void result.mutate();
        }}
      />
    );
  if (!result.data) return <LoadingState label="Загружаем расписание…" />;
  if (result.data.total > result.data.records.length)
    return (
      <ErrorState error="За неделю найдено слишком много интервалов. Расписание нельзя изменять по неполному списку." />
    );
  const refresh = () => {
    void result.mutate();
  };
  return (
    <>
      {removalError ? <ErrorState error={removalError} /> : null}
      {canEdit && savedOperation ? (
        <Button
          variant="outline"
          className="self-start"
          onClick={() => {
            if (savedOperation.request.mode === "work_interval_delete")
              setRemoving({
                request: savedOperation.request as ScheduleRemovalRequest,
                isBreak:
                  savedOperation.presentation === "schedule-break-removal",
              });
            else {
              const request = savedOperation.request as ScheduleIntervalRequest;
              setEditing({
                days: [
                  Temporal.Instant.from(request.startsAt)
                    .toZonedDateTimeISO(context.timeZone)
                    .toPlainDate()
                    .toString(),
                ],
                existing: result.data?.records.find(
                  (record) => record.recordID === request.intervalId,
                ),
                restoreRequest: request,
                ...(request.kind === "online_block"
                  ? { fixedKind: "online_block" }
                  : {}),
              });
            }
          }}
        >
          Подтвердить результат сохранённого действия
        </Button>
      ) : null}
      <EmployeeScheduleWeek
        context={context}
        days={week.days}
        intervals={result.data.records}
        selectedDays={selectedDays}
        onSelectedDaysChange={setSelectedDays}
        canEdit={canEdit}
        onRemoveDays={() => setAction("remove-days")}
        onNavigate={(offset) =>
          onDateChange(
            Temporal.PlainDate.from(week.days[0])
              .add({ days: offset })
              .toString(),
          )
        }
        onToday={() =>
          onDateChange(Temporal.Now.plainDateISO(context.timeZone).toString())
        }
        onAdd={() => setAction("add-days")}
        onSelectTime={(day, startTime, endTime) =>
          setEditing({ days: [day], initialTime: { startTime, endTime } })
        }
        onEdit={(existing) =>
          setEditing({
            days: [
              Temporal.Instant.from(String(existing.starts_at))
                .toZonedDateTimeISO(context.timeZone)
                .toPlainDate()
                .toString(),
            ],
            existing,
          })
        }
      />
      {canEdit && action ? (
        <EmployeeScheduleActions
          employeeId={context.employeeId}
          branchId={context.branchId}
          date={week.days[0]}
          action={action}
          onClose={() => setAction(null)}
          onSaved={() => {
            refresh();
            onSaved?.();
          }}
        />
      ) : null}
      {canEdit && removing ? (
        <EmployeeScheduleRemovalDialog
          context={context}
          request={removing.request}
          isBreak={removing.isBreak}
          title={removing.isBreak ? "Удалить перерыв" : undefined}
          intervalLabel={removing.isBreak ? "Перерывов" : undefined}
          onClose={() => setRemoving(null)}
          onRefresh={refresh}
          onSaved={() => {
            refresh();
            onSaved?.();
          }}
        />
      ) : null}
      {canEdit && editing ? (
        <EmployeeScheduleDialog
          context={context}
          {...editing}
          onRemoveBreak={(record) => {
            setRemovalError("");
            try {
              const request = scheduleBreakRemoval(context, record);
              setEditing(null);
              setRemoving({ request, isBreak: true });
            } catch (error) {
              setEditing(null);
              setRemovalError((error as Error).message);
              refresh();
            }
          }}
          onClose={() => setEditing(null)}
          onRefresh={refresh}
          onSaved={() => {
            refresh();
            onSaved?.();
          }}
        />
      ) : null}
    </>
  );
}
