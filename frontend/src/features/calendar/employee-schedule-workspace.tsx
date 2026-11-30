"use client";

import { useId, useState } from "react";
import { useSearchParams } from "next/navigation";
import useSWR from "swr";
import { Temporal } from "@js-temporal/polyfill";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { api, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { Button } from "@/components/ui/button";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  LoadingState,
  ErrorState,
  EmptyState,
} from "@/components/shared/async-state";
import { EmployeeScheduleTab } from "./employee-schedule-tab";
import {
  EmployeeScheduleActions,
  type EmployeeScheduleAction,
} from "./employee-schedule-actions";
import { EmployeeScheduleMatrix } from "./employee-schedule-matrix";
import { loadScheduleIntervals } from "./employee-schedule-loader";
import { schedulePeriod } from "./employee-schedule-model";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DatePicker } from "@/components/shared/date-time-picker";
import { ChevronLeft, ChevronRight } from "lucide-react";

async function scheduleRecords(
  module: string,
  networkId: string,
  filters: Record<string, string>,
) {
  const records: RecordData[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await api<CursorRecordPage>(
        recordPath(module, networkId, {
          ...filters,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (
        record.module !== module ||
        record.network_id !== networkId ||
        ids.has(record.recordID)
      )
        throw Error("Список сотрудников изменился. Обновите расписание.");
      ids.add(record.recordID);
      records.push(record);
    }
    if (records.length > 5000)
      throw Error("Слишком много сотрудников или назначений. Уточните филиал.");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw Error("Не удалось полностью загрузить сотрудников.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function EmployeeScheduleWorkspace() {
  const workspace = useWorkspace();
  const scope = JSON.stringify([
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
    workspace.schema.actor,
    workspace.schema.permissions,
  ]);
  return <ScheduleMatrixWorkspace key={scope} />;
}
function ScheduleMatrixWorkspace() {
  const workspace = useWorkspace();
  const params = useSearchParams();
  const branchControlId = useId(),
    employeeControlId = useId();
  const requestedBranch = params.get("branch") ?? workspace.branchId;
  const branch = requestedBranch
    ? workspace.branches.find((item) => item.recordID === requestedBranch)
    : workspace.branches.length === 1
      ? workspace.branches[0]
      : undefined;
  const timeZone = String(branch?.timezone ?? workspace.timeZone);
  const today = Temporal.Now.plainDateISO(timeZone).toString();
  const [date, setDate] = useState(() => {
    try {
      return Temporal.PlainDate.from(params.get("date") ?? today).toString();
    } catch {
      return today;
    }
  });
  const [view, setView] = useState<"month" | "week">(
    params.get("view") === "month" ? "month" : "week",
  );
  const [active, setActive] = useState<{
    employeeId: string;
    date: string;
    action: EmployeeScheduleAction;
  } | null>(null);
  const [employee, setEmployee] = useState<RecordData | null>(null);
  const period = schedulePeriod(date, timeZone, view);
  const allowed = ["employees", "employee_branches", "work_intervals"].every(
    (handle) =>
      workspace.schema.modules.some((module) => module.handle === handle) &&
      (!workspace.schema.permissions.readableModules ||
        workspace.schema.permissions.readableModules.includes(handle)),
  );
  const canEdit =
    workspace.schema.permissions.actions.includes("WF-04") &&
    workspace.schema.permissions.operations?.includes("work_interval") === true;
  const scope = JSON.stringify([
    workspace.identity.userId,
    workspace.networkId,
    branch?.recordID,
    workspace.schema.actor,
    workspace.schema.permissions,
    period.from,
    period.to,
  ]);
  const data = useSWR(
    allowed && branch ? ["schedule-matrix", scope] : null,
    async () => {
      const [staff, assignments, intervals] = await Promise.all([
        scheduleRecords("employees", workspace.networkId, {}),
        scheduleRecords("employee_branches", workspace.networkId, {
          "filter.branch_id": branch!.recordID,
          "filter.active": "true",
        }),
        loadScheduleIntervals(
          workspace.networkId,
          branch!.recordID,
          period.from,
          period.to,
        ),
      ]);
      const ids = new Set(
        assignments
          .filter(
            (item) =>
              item.active === true &&
              item.branch_id === branch!.recordID &&
              typeof item.valid_from === "string" &&
              item.valid_from <= period.days.at(-1)! &&
              (!item.valid_to || String(item.valid_to) >= period.days[0]),
          )
          .map((item) => String(item.employee_id)),
      );
      const scheduledIds = new Set(
        intervals.map((item) => String(item.employee_id ?? "")),
      );
      return {
        scope,
        intervals,
        records: staff
          .filter(
            (item) =>
              (item.status === "active" && ids.has(item.recordID)) ||
              scheduledIds.has(item.recordID),
          )
          .sort((a, b) => recordLabel(a).localeCompare(recordLabel(b), "ru")),
      };
    },
    { keepPreviousData: false },
  );
  const updateSelection = (key: "branch" | "employee", value: string) => {
    const next = new URLSearchParams(params.toString());
    next.set("tab", "schedule");
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === "branch") next.delete("employee");
    window.history.replaceState(null, "", `/employees?${next}`);
    if (key === "branch") workspace.setBranchId?.(value);
  };
  const navigate = (nextDate: string, nextView = view) => {
    setDate(nextDate);
    setView(nextView);
    setActive(null);
    setEmployee(null);
    const next = new URLSearchParams(params.toString());
    next.set("tab", "schedule");
    next.set("date", nextDate);
    next.set("view", nextView);
    window.history.replaceState(null, "", `/employees?${next}`);
  };
  const current = data.data?.scope === scope ? data.data : undefined;
  const activeEmployee = current?.records.find(
    (record) => record.recordID === active?.employeeId,
  );
  const requestedEmployee = params.get("employee") ?? "";
  const shown =
    current?.records.filter(
      (item) => !requestedEmployee || item.recordID === requestedEmployee,
    ) ?? [];
  const label =
    view === "month"
      ? Temporal.PlainDate.from(date).toLocaleString("ru-RU", {
          month: "long",
          year: "numeric",
        })
      : `${Temporal.PlainDate.from(period.days[0]).toLocaleString("ru-RU", { day: "numeric", month: "short" })} — ${Temporal.PlainDate.from(period.days.at(-1)!).toLocaleString("ru-RU", { day: "numeric", month: "short" })}`;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Предыдущий период"
          onClick={() =>
            navigate(
              Temporal.PlainDate.from(date)
                .subtract(view === "month" ? { months: 1 } : { days: 7 })
                .toString(),
            )
          }
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button variant="outline" onClick={() => navigate(today)}>
          Сегодня
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Следующий период"
          onClick={() =>
            navigate(
              Temporal.PlainDate.from(date)
                .add(view === "month" ? { months: 1 } : { days: 7 })
                .toString(),
            )
          }
        >
          <ChevronRight aria-hidden="true" />
        </Button>
        <span className="text-sm font-medium" aria-live="polite">
          {label}
        </span>
        <ToggleGroup
          type="single"
          value={view}
          onValueChange={(value) => {
            if (value === "month" || value === "week") navigate(date, value);
          }}
          aria-label="Вид рабочего расписания"
        >
          <ToggleGroupItem value="month">Месяц</ToggleGroupItem>
          <ToggleGroupItem value="week">Неделя</ToggleGroupItem>
        </ToggleGroup>
        <DatePicker
          className="ml-auto max-w-44"
          value={date}
          onChange={(value) => {
            if (value) navigate(value);
          }}
          required
          timeZone={timeZone}
          aria-label="Дата рабочего расписания"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={branchControlId} className="text-sm font-medium">
          Филиал
        </label>
        <NativeSelect
          id={branchControlId}
          value={branch?.recordID ?? ""}
          onChange={(event) => updateSelection("branch", event.target.value)}
        >
          <NativeSelectOption value="">Выберите филиал</NativeSelectOption>
          {workspace.branches.map((item) => (
            <NativeSelectOption key={item.recordID} value={item.recordID}>
              {recordLabel(item)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <label htmlFor={employeeControlId} className="text-sm font-medium">
          Сотрудник
        </label>
        <NativeSelect
          id={employeeControlId}
          value={requestedEmployee}
          onChange={(event) => updateSelection("employee", event.target.value)}
        >
          <NativeSelectOption value="">Все сотрудники</NativeSelectOption>
          {current?.records.map((item) => (
            <NativeSelectOption key={item.recordID} value={item.recordID}>
              {recordLabel(item)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {!allowed ? (
        <ErrorState error="У вашей роли нет доступа к сотрудникам, назначениям или расписанию." />
      ) : !branch ? (
        <EmptyState title="Выберите филиал" />
      ) : data.error ? (
        <ErrorState
          error={data.error.message}
          onRetry={() => void data.mutate()}
        />
      ) : !current ? (
        <LoadingState label="Загружаем рабочее расписание…" />
      ) : !shown.length ? (
        <EmptyState title="В периоде нет назначенных сотрудников" />
      ) : (
        <EmployeeScheduleMatrix
          context={{
            userId: workspace.identity.userId,
            networkId: workspace.networkId,
            branchId: branch.recordID,
            timeZone,
          }}
          employees={shown}
          intervals={current.intervals}
          days={period.days}
          canEdit={canEdit}
          onEmployee={setEmployee}
          onAction={(employeeId, chosenDate, action) =>
            setActive({ employeeId, date: chosenDate, action })
          }
        />
      )}
      {active && branch ? (
        <EmployeeScheduleActions
          {...active}
          employeeName={
            activeEmployee ? recordLabel(activeEmployee) : undefined
          }
          branchId={branch.recordID}
          onClose={() => setActive(null)}
          onSaved={() => void data.mutate()}
        />
      ) : null}
      {employee && branch ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setEmployee(null);
          }}
        >
          <DialogContent
            className="max-h-[90dvh] max-w-[95vw] overflow-y-auto"
            aria-describedby={undefined}
          >
            <DialogHeader>
              <DialogTitle>{recordLabel(employee)}</DialogTitle>
            </DialogHeader>
            <EmployeeScheduleTab
              employeeId={employee.recordID}
              branchId={branch.recordID}
              initialDate={date}
              onSaved={() => void data.mutate()}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
