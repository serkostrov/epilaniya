"use client";

import { DatePicker } from "@/components/shared/date-time-picker";

import { useEffect, useId, useMemo, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import useSWR from "swr";
import { RefreshCw } from "lucide-react";
import { api, recordPath } from "@/lib/api";
import { money, recordLabel } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  summarizeEmployees,
  summarizePositions,
  scaledLabel,
} from "./finance-analytics-model";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const PAGE_SIZE = 500;
const MAX_SOURCE_ROWS = 10_000;

async function allRecords(
  module: string,
  networkId: string,
  filters: Record<string, string | undefined> = {},
): Promise<RecordData[]> {
  const records: RecordData[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await api<CursorRecordPage>(
      recordPath(module, networkId, {
        ...filters,
        pagination: "cursor",
        limit: PAGE_SIZE,
        cursor,
      }),
    );
    records.push(...page.records);
    if (
      records.length > MAX_SOURCE_ROWS ||
      (page.hasMore && records.length >= MAX_SOURCE_ROWS)
    )
      throw new Error(
        "Слишком много данных для выбранной сводки. Сузьте период или выберите сотрудника.",
      );
    if (!page.hasMore) return records;
    if (!page.nextCursor || page.records.length === 0)
      throw new Error(
        "Не удалось полностью прочитать данные сводки. Повторите запрос.",
      );
    cursor = page.nextCursor;
  }
}

function validPeriod(from: string, to: string) {
  try {
    return (
      Temporal.PlainDate.from(from).toString() === from &&
      Temporal.PlainDate.from(to).toString() === to &&
      from <= to
    );
  } catch {
    return false;
  }
}

function instantRange(from: string, to: string, timeZone?: string) {
  const first = Temporal.PlainDate.from(from);
  const afterLast = Temporal.PlainDate.from(to).add({ days: 1 });
  // An all-branch query includes both calendar edges for every IANA time zone.
  // Each row is then checked against its own branch's local calendar date.
  const start = timeZone ? first : first.subtract({ days: 1 });
  const end = timeZone ? afterLast : afterLast.add({ days: 1 });
  const zone = timeZone ?? "UTC";
  return {
    from: start.toZonedDateTime(zone).toInstant().toString(),
    to: end.toZonedDateTime(zone).toInstant().toString(),
  };
}

type AnalyticsSnapshot = {
  deliveries?: RecordData[];
  attendance?: RecordData[];
  sales?: RecordData[];
  payrollLines?: RecordData[];
  assignments?: RecordData[];
  payrollState?: string;
};

export function FinanceAnalytics() {
  const {
    identity,
    networkId,
    branchId,
    setBranchId,
    branches,
    schema,
    timeZone,
  } = useWorkspace();
  const id = useId();
  const [from, setFrom] = useState(() =>
    Temporal.Now.plainDateISO(timeZone).toString(),
  );
  const [to, setTo] = useState(from);
  const [employeeId, setEmployeeId] = useState("");
  const [positionId, setPositionId] = useState("");
  useEffect(() => {
    setEmployeeId("");
    setPositionId("");
  }, [networkId]);

  const canRead = (handle: string) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle));
  const readable = {
    employees: canRead("employees"),
    positions: canRead("positions"),
    assignments: canRead("employee_branches"),
    deliveries: canRead("service_deliveries"),
    attendance: canRead("attendance_records"),
    sales: canRead("sales"),
    payroll:
      canRead("payroll_periods") &&
      canRead("payroll_runs") &&
      canRead("payroll_lines"),
  };
  const actorScope = JSON.stringify({
    user: identity.userId,
    actor: schema.actor.id,
    network: networkId,
    employee: schema.actor.employeeId ?? null,
    superuser: schema.actor.superuser,
    roles: [...schema.actor.roles].sort(),
    branches: [...schema.actor.branches].sort(),
    readable: schema.permissions.readableModules
      ? [...schema.permissions.readableModules].sort()
      : null,
    editable: [...schema.permissions.editableModules].sort(),
    actions: [...schema.permissions.actions].sort(),
    actorSnapshot: schema.actor,
  });
  const employees = useSWR<RecordData[]>(
    readable.employees ? ["finance-employees", actorScope, networkId] : null,
    () => allRecords("employees", networkId),
  );
  const positions = useSWR<RecordData[]>(
    readable.positions ? ["finance-positions", actorScope, networkId] : null,
    () => allRecords("positions", networkId),
  );
  const knownEmployeeId = employees.data?.some(
    (row) => row.recordID === employeeId,
  )
    ? employeeId
    : "";
  const knownPositionId = positions.data?.some(
    (row) => row.recordID === positionId,
  )
    ? positionId
    : "";
  const valid = validPeriod(from, to);
  const zones = useMemo(
    () =>
      new Map(
        branches.map((branch) => [
          branch.recordID,
          String(branch.timezone ?? "UTC"),
        ]),
      ),
    [branches],
  );
  const zoneKey = [...zones]
    .map(([branch, zone]) => `${branch}:${zone}`)
    .sort()
    .join("|");
  const anySource =
    readable.deliveries ||
    readable.attendance ||
    readable.sales ||
    readable.payroll;
  const sourceKey =
    readable.employees && employees.data && valid && anySource
      ? [
          "finance-analytics",
          actorScope,
          networkId,
          branchId,
          from,
          to,
          knownEmployeeId,
          knownPositionId,
          zoneKey,
        ]
      : null;
  const snapshot = useSWR<AnalyticsSnapshot>(sourceKey, async () => {
    const selectedZone = branchId ? zones.get(branchId) : undefined;
    if (branchId && !selectedZone)
      throw new Error("Не найден часовой пояс выбранного филиала");
    const range = instantRange(from, to, selectedZone);
    const branchFilter = branchId ? { "filter.branch_id": branchId } : {};
    const performerFilter = knownEmployeeId
      ? { "filter.employee_id": knownEmployeeId }
      : {};
    const sellerFilter = knownEmployeeId
      ? { "filter.seller_id": knownEmployeeId }
      : {};
    const [deliveries, attendance, sales, periods, assignments] =
      await Promise.all([
        readable.deliveries
          ? allRecords("service_deliveries", networkId, {
              ...branchFilter,
              ...performerFilter,
              "from.occurred_at": range.from,
              "to.occurred_at": range.to,
            })
          : undefined,
        readable.attendance
          ? allRecords("attendance_records", networkId, {
              ...branchFilter,
              ...performerFilter,
              "from.work_date": from,
              "to.work_date": Temporal.PlainDate.from(to)
                .add({ days: 1 })
                .toString(),
            })
          : undefined,
        readable.sales
          ? allRecords("sales", networkId, {
              ...branchFilter,
              ...sellerFilter,
              "filter.state": "posted",
              "from.sold_at": range.from,
              "to.sold_at": range.to,
            })
          : undefined,
        readable.payroll
          ? allRecords("payroll_periods", networkId, {
              "filter.period_from": from,
              "filter.period_to": to,
            })
          : undefined,
        branchId && readable.assignments
          ? allRecords("employee_branches", networkId, branchFilter)
          : undefined,
      ]);
    if (periods && periods.length > 1)
      throw new Error("Найдено несколько расчётов зарплаты за один период");
    const period = periods?.[0];
    const runId =
      period && ["calculated", "closed"].includes(String(period.state))
        ? String(period.active_run_id ?? "")
        : "";
    if (runId) {
      const run = await api<RecordData>(
        `/v1/records/payroll_runs/${encodeURIComponent(runId)}?networkId=${encodeURIComponent(networkId)}`,
      );
      if (run.state !== "succeeded" || run.period_id !== period!.recordID)
        throw new Error("Активный расчёт зарплаты не подтверждён");
    }
    const payrollLines = runId
      ? await allRecords("payroll_lines", networkId, {
          ...(branchId ? { "filter.branch_id": branchId } : {}),
          ...(knownEmployeeId ? { "filter.employee_id": knownEmployeeId } : {}),
          "filter.payroll_run_id": runId,
        })
      : undefined;
    if (runId) {
      const current = await api<RecordData>(
        `/v1/records/payroll_periods/${encodeURIComponent(period!.recordID)}?networkId=${encodeURIComponent(networkId)}`,
      );
      if (
        String(current.active_run_id ?? "") !== runId ||
        current.state !== period!.state
      )
        throw new Error(
          "Расчёт зарплаты изменился во время чтения. Обновите сводку.",
        );
    }
    return {
      deliveries,
      attendance,
      sales,
      payrollLines,
      assignments,
      payrollState: String(period?.state ?? ""),
    };
  });
  const result = useMemo(() => {
    if (!employees.data || !snapshot.data) return { rows: [], error: "" };
    try {
      const selected = employees.data.filter(
        (employee) =>
          (!knownEmployeeId || employee.recordID === knownEmployeeId) &&
          (!knownPositionId || employee.position_id === knownPositionId),
      );
      let rows = summarizeEmployees({
        employees: selected,
        ...snapshot.data,
        from,
        to,
        branchId,
        branchZones: zones,
      });
      if (branchId && snapshot.data.assignments) {
        const assigned = new Set(
          snapshot.data.assignments
            .filter(
              (assignment) =>
                assignment.branch_id === branchId &&
                (assignment.active === true || assignment.active === "true") &&
                String(assignment.valid_from ?? "") <= to &&
                (!assignment.valid_to || String(assignment.valid_to) >= from),
            )
            .map((assignment) => String(assignment.employee_id)),
        );
        rows = rows.filter(
          (row) =>
            row.employee.recordID === knownEmployeeId ||
            assigned.has(row.employee.recordID) ||
            (row.services !== null && row.services !== 0n) ||
            row.approvedHours !== null ||
            (row.salesMinor !== null && row.salesMinor !== 0n) ||
            (row.salaryMinor !== null && row.salaryMinor !== 0n),
        );
      }
      rows.sort((left, right) =>
        recordLabel(left.employee).localeCompare(
          recordLabel(right.employee),
          "ru",
        ),
      );
      return { rows, error: "" };
    } catch (error) {
      return {
        rows: [],
        error:
          error instanceof Error
            ? error.message
            : "Не удалось рассчитать сводку",
      };
    }
  }, [
    employees.data,
    snapshot.data,
    knownEmployeeId,
    knownPositionId,
    from,
    to,
    branchId,
    zones,
  ]);
  const positionNames = new Map(
    (positions.data ?? []).map((row) => [row.recordID, recordLabel(row)]),
  );
  const positionRows = summarizePositions(result.rows).sort((left, right) =>
    (positionNames.get(left.positionId) ?? left.positionId).localeCompare(
      positionNames.get(right.positionId) ?? right.positionId,
      "ru",
    ),
  );

  if (!readable.employees || !anySource)
    return (
      <p className="text-sm text-muted-foreground">
        Для аналитики сотрудников нет доступа к необходимым источникам.
      </p>
    );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Аналитика сотрудников</CardTitle>
        <p className="text-sm text-muted-foreground">
          Оказанные услуги, подтверждённый табель, проведённые продажи и расчёт
          зарплаты по доступным данным.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <label
            className="flex flex-col gap-1 text-sm"
            htmlFor={`${id}-branch`}
          >
            Филиал
            <NativeSelect
              className="w-full"
              id={`${id}-branch`}
              value={branchId}
              onChange={(event) => setBranchId?.(event.target.value)}
            >
              <NativeSelectOption value="">Все филиалы</NativeSelectOption>
              {branches.map((branch) => (
                <NativeSelectOption
                  key={branch.recordID}
                  value={branch.recordID}
                >
                  {recordLabel(branch)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label
            className="flex flex-col gap-1 text-sm"
            htmlFor={`${id}-employee`}
          >
            Сотрудник
            <NativeSelect
              className="w-full"
              id={`${id}-employee`}
              value={knownEmployeeId}
              onChange={(event) => setEmployeeId(event.target.value)}
              disabled={!employees.data}
            >
              <NativeSelectOption value="">Все сотрудники</NativeSelectOption>
              {employees.data?.map((employee) => (
                <NativeSelectOption
                  key={employee.recordID}
                  value={employee.recordID}
                >
                  {recordLabel(employee)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          {readable.positions ? (
            <label
              className="flex flex-col gap-1 text-sm"
              htmlFor={`${id}-position`}
            >
              Должность сейчас
              <NativeSelect
                className="w-full"
                id={`${id}-position`}
                value={knownPositionId}
                onChange={(event) => setPositionId(event.target.value)}
                disabled={!positions.data}
              >
                <NativeSelectOption value="">Все должности</NativeSelectOption>
                {positions.data?.map((position) => (
                  <NativeSelectOption
                    key={position.recordID}
                    value={position.recordID}
                  >
                    {recordLabel(position)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-sm" htmlFor={`${id}-from`}>
            С даты
            <DatePicker
              timeZone={timeZone}
              id={`${id}-from`}
              value={from}
              onChange={(value) => setFrom(value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor={`${id}-to`}>
            По дату
            <DatePicker
              timeZone={timeZone}
              id={`${id}-to`}
              value={to}
              onChange={(value) => setTo(value)}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const today = Temporal.Now.plainDateISO(
                branchId ? (zones.get(branchId) ?? timeZone) : timeZone,
              ).toString();
              setFrom(today);
              setTo(today);
            }}
          >
            Сегодня
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!sourceKey || snapshot.isLoading}
            onClick={() => void snapshot.mutate()}
          >
            <RefreshCw data-icon="inline-start" /> Обновить
          </Button>
          {!valid ? (
            <span className="text-sm text-destructive">
              Проверьте даты периода.
            </span>
          ) : null}
        </div>
        {employees.error || positions.error ? (
          <ErrorState
            error={(employees.error ?? positions.error).message}
            onRetry={() => {
              void employees.mutate();
              void positions.mutate();
            }}
          />
        ) : !employees.data || (readable.positions && !positions.data) ? (
          <LoadingState />
        ) : snapshot.error ? (
          <ErrorState
            error={snapshot.error.message}
            onRetry={() => void snapshot.mutate()}
          />
        ) : !valid ? null : !snapshot.data ? (
          <LoadingState />
        ) : result.error ? (
          <ErrorState
            error={result.error}
            onRetry={() => void snapshot.mutate()}
          />
        ) : result.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Сотрудников по фильтрам нет.
          </p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Услуги — количество по фактам оказания с учётом сторно; часы —
              только утверждённый табель; сумма — продажи продавца до возвратов,
              не выручка мастера. Зарплата показана только для активного
              расчёта, точно совпадающего с датами периода.
              {snapshot.data.payrollState === "calculated"
                ? " Расчёт зарплаты предварительный."
                : ""}
              {branchId ? " Сетевые начисления без филиала не включены." : ""}
              {branchId && !readable.assignments
                ? " Список сотрудников — весь доступный персонал сети; значения только по выбранному филиалу."
                : ""}
            </p>
            <div className="text-xs text-muted-foreground sm:hidden">
              Таблицу можно прокрутить вправо.
            </div>
            <Table className="min-w-[760px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Сотрудник</TableHead>
                  <TableHead>Должность сейчас</TableHead>
                  <TableHead className="text-right">Услуги, нетто</TableHead>
                  <TableHead className="text-right">Часы по табелю</TableHead>
                  <TableHead className="text-right">Продажи</TableHead>
                  <TableHead className="text-right">Начислено</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.rows.map((row) => (
                  <TableRow key={row.employee.recordID}>
                    <TableCell className="font-medium">
                      {recordLabel(row.employee)}
                    </TableCell>
                    <TableCell>
                      {positionNames.get(
                        String(row.employee.position_id ?? ""),
                      ) ?? "—"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.services === null ? "—" : scaledLabel(row.services)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.approvedHours === null
                        ? "—"
                        : scaledLabel(row.approvedHours)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.salesMinor === null
                        ? "—"
                        : money(row.salesMinor.toString())}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.salaryMinor === null
                        ? "—"
                        : money(row.salaryMinor.toString())}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {readable.positions && positionRows.length > 0 ? (
              <section
                className="flex flex-col gap-2"
                aria-label="Итого по должностям"
              >
                <h3 className="font-heading text-base font-medium">
                  По должностям
                </h3>
                <Table className="min-w-[760px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Должность сейчас</TableHead>
                      <TableHead className="text-right">Сотрудников</TableHead>
                      <TableHead className="text-right">
                        Услуги, нетто
                      </TableHead>
                      <TableHead className="text-right">
                        Часы по табелю
                      </TableHead>
                      <TableHead className="text-right">Продажи</TableHead>
                      <TableHead className="text-right">Начислено</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {positionRows.map((row) => (
                      <TableRow key={row.positionId}>
                        <TableCell className="font-medium">
                          {positionNames.get(row.positionId) ?? "Без должности"}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.employees}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.services === null
                            ? "—"
                            : scaledLabel(row.services)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.approvedHours === null
                            ? "—"
                            : scaledLabel(row.approvedHours)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.salesMinor === null
                            ? "—"
                            : money(row.salesMinor.toString())}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.salaryMinor === null
                            ? "—"
                            : money(row.salaryMinor.toString())}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </section>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Доступные вашей роли сотрудники и факты. «—» означает, что
              источник или подтверждённый расчёт отсутствует; это не ноль.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
