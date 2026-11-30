"use client";

import { DatePicker } from "@/components/shared/date-time-picker";

import { useMemo, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import useSWR from "swr";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { api, recordPath } from "@/lib/api";
import { dateLabel, money } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { projectPayrollFacts, quantityLabel } from "./finance-payroll-model";
import {
  dailyPayrollPeriod,
  payrollSalaryKey,
  payrollSalaryLines,
  readPayrollSalary,
  type PayrollSalarySnapshot,
} from "./finance-payroll-read";

const PAGE_SIZE = 500;
const MAX_ROWS = 10000;

async function allRecords(
  module: string,
  networkId: string,
  filters: Record<string, string | number | undefined> = {},
  maxRows = MAX_ROWS,
): Promise<RecordData[]> {
  const records: RecordData[] = [];
  let cursor: string | null = null;
  do {
    const page: CursorRecordPage = await api(
      recordPath(module, networkId, {
        ...filters,
        pagination: "cursor",
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    );
    records.push(...page.records);
    if (
      records.length > maxRows ||
      (records.length === maxRows && page.hasMore)
    ) {
      throw new Error(
        "Для полного отчёта записей слишком много. Уточните филиал, сотрудника или дату.",
      );
    }
    if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor)) {
      throw new Error("Не удалось дочитать страницу отчёта. Повторите запрос.");
    }
    cursor = page.hasMore ? page.nextCursor : null;
  } while (cursor);
  return records;
}

function dateRange(from: string, to: string) {
  const first = Temporal.PlainDate.from(from);
  const last = Temporal.PlainDate.from(to);
  if (Temporal.PlainDate.compare(first, last) > 0)
    throw new Error("Начало периода позже конца");
  return {
    from: first.toString(),
    endExclusive: last.add({ days: 1 }).toString(),
  };
}

function serviceEnvelope(
  from: string,
  endExclusive: string,
  branches: RecordData[],
) {
  const zones = branches.map((branch) => String(branch.timezone ?? "UTC"));
  if (!zones.length) throw new Error("Нет доступных филиалов для отчёта");
  const starts = zones.map((zone) =>
    Temporal.PlainDate.from(from).toZonedDateTime(zone).toInstant(),
  );
  const ends = zones.map((zone) =>
    Temporal.PlainDate.from(endExclusive).toZonedDateTime(zone).toInstant(),
  );
  starts.sort(Temporal.Instant.compare);
  ends.sort(Temporal.Instant.compare);
  return { start: starts[0].toString(), end: ends.at(-1)!.toString() };
}

async function visitItemsFor(
  networkId: string,
  ids: string[],
): Promise<RecordData[]> {
  const records: RecordData[] = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const page: CursorRecordPage = await api(
      recordPath("visit_items", networkId, {
        ids: ids.slice(offset, offset + 100).join(","),
        pagination: "cursor",
        limit: 100,
      }),
    );
    records.push(...page.records);
    if (page.hasMore)
      throw new Error("Строки визитов не удалось прочитать полностью");
  }
  return records;
}

type Services = { deliveries: RecordData[]; visitItems: RecordData[] | null };
type Period = RecordData & {
  period_from?: string;
  period_to?: string;
  active_run_id?: string;
};

export function FinancePayrollOverview() {
  const {
    networkId,
    branchId,
    setBranchId,
    timeZone,
    schema,
    branches,
    identity,
  } = useWorkspace();
  // Do not reuse a previous actor's SWR pages after login, role or branch-scope changes.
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
  const readable = (handle: string) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle));
  const canReadEmployees = readable("employees");
  const canReadPositions = readable("positions");
  const canReadPeriods = readable("payroll_periods");
  const canReadSalary = readable("payroll_runs") && readable("payroll_lines");
  const canReadAttendance = readable("attendance_records");
  const canReadServices = readable("service_deliveries");
  const canReadVisitItems = readable("visit_items");
  const [viewId, setViewId] = useState("day");
  const [date, setDate] = useState(() =>
    Temporal.Now.plainDateISO(timeZone).toString(),
  );
  const [positionId, setPositionId] = useState("all");
  const [employeeId, setEmployeeId] = useState("all");

  const employees = useSWR<RecordData[]>(
    canReadEmployees
      ? ["finance-payroll-employees", actorScope, networkId]
      : null,
    () => allRecords("employees", networkId, {}, 5000),
  );
  const positions = useSWR<RecordData[]>(
    canReadPositions
      ? ["finance-payroll-positions", actorScope, networkId]
      : null,
    () => allRecords("positions", networkId, {}, 5000),
  );
  const periods = useSWR<Period[]>(
    canReadPeriods ? ["finance-payroll-periods", actorScope, networkId] : null,
    () =>
      allRecords(
        "payroll_periods",
        networkId,
        { sort: "period_from", direction: "desc" },
        5000,
      ),
  );
  const selectedPeriod = periods.data?.find((row) => row.recordID === viewId);
  const requestedPeriod = viewId !== "day";
  const isPeriod = requestedPeriod && Boolean(selectedPeriod);
  const from = requestedPeriod
    ? String(selectedPeriod?.period_from ?? "")
    : date;
  const to = requestedPeriod ? String(selectedPeriod?.period_to ?? "") : date;
  let range: ReturnType<typeof dateRange> | null = null;
  try {
    range = dateRange(from, to);
  } catch {
    /* Invalid input stops reads until corrected. */
  }
  const visibleEmployees = useMemo(
    () =>
      (employees.data ?? []).filter(
        (row) => positionId === "all" || row.position_id === positionId,
      ),
    [employees.data, positionId],
  );
  const scopedEmployeeId = visibleEmployees.some(
    (row) => row.recordID === employeeId,
  )
    ? employeeId
    : "";
  const employeeFilter = scopedEmployeeId
    ? { "filter.employee_id": scopedEmployeeId }
    : {};
  const branchFilter = branchId ? { "filter.branch_id": branchId } : {};
  const visibleBranches = branchId
    ? branches.filter((row) => row.recordID === branchId)
    : branches;
  const zoneSignature = visibleBranches
    .map((row) => `${row.recordID}:${String(row.timezone ?? "UTC")}`)
    .join("|");

  const attendance = useSWR<RecordData[]>(
    canReadAttendance && range && canReadEmployees
      ? [
          "finance-payroll-attendance",
          actorScope,
          networkId,
          branchId,
          scopedEmployeeId,
          range.from,
          range.endExclusive,
        ]
      : null,
    () =>
      allRecords("attendance_records", networkId, {
        ...branchFilter,
        ...employeeFilter,
        "from.work_date": range!.from,
        "to.work_date": range!.endExclusive,
      }),
  );

  const services = useSWR<Services>(
    canReadServices && range && canReadEmployees
      ? [
          "finance-payroll-services",
          actorScope,
          networkId,
          branchId,
          scopedEmployeeId,
          range.from,
          range.endExclusive,
          zoneSignature,
          canReadVisitItems,
        ]
      : null,
    async () => {
      const envelope = serviceEnvelope(
        range!.from,
        range!.endExclusive,
        visibleBranches,
      );
      const source = await allRecords("service_deliveries", networkId, {
        ...branchFilter,
        ...employeeFilter,
        "from.occurred_at": envelope.start,
        "to.occurred_at": envelope.end,
      });
      const branchZones = new Map(
        visibleBranches.map((row) => [
          row.recordID,
          String(row.timezone ?? "UTC"),
        ]),
      );
      const deliveries = source.filter((row) => {
        const zone = branchZones.get(String(row.branch_id));
        if (!zone)
          throw new Error(
            "Филиал факта услуги недоступен для определения местной даты",
          );
        const day = Temporal.Instant.from(String(row.occurred_at))
          .toZonedDateTimeISO(zone)
          .toPlainDate()
          .toString();
        return day >= range!.from && day < range!.endExclusive;
      });
      const ids = [
        ...new Set(
          deliveries
            .map((row) => String(row.visit_item_id ?? ""))
            .filter(Boolean),
        ),
      ];
      return {
        deliveries,
        visitItems: canReadVisitItems
          ? await visitItemsFor(networkId, ids)
          : null,
      };
    },
  );

  const dailyPeriod = useMemo(() => {
    try {
      return {
        period:
          !requestedPeriod && periods.data
            ? dailyPayrollPeriod(periods.data, date)
            : undefined,
        error: null as Error | null,
      };
    } catch (error) {
      return { period: undefined, error: error as Error };
    }
  }, [requestedPeriod, periods.data, date]);
  const salaryPeriod = requestedPeriod ? selectedPeriod : dailyPeriod.period;
  const activeRunId =
    salaryPeriod &&
    (requestedPeriod ||
      ["calculated", "closed"].includes(String(salaryPeriod.state)))
      ? String(salaryPeriod.active_run_id ?? "")
      : "";
  const salaryContext = {
    actorScope,
    networkId,
    branchId,
    positionId,
    employeeId: scopedEmployeeId,
    viewId,
    from,
    to,
  };
  const salaryKey =
    canReadSalary && canReadPeriods && canReadEmployees && activeRunId && range
      ? payrollSalaryKey(salaryContext, salaryPeriod!)
      : null;
  const salary = useSWR<PayrollSalarySnapshot>(
    salaryKey,
    () =>
      readPayrollSalary(salaryContext, salaryPeriod!, {
        get: (module, id, network) =>
          api<RecordData>(
            `/v1/records/${module}/${encodeURIComponent(id)}?networkId=${encodeURIComponent(network)}`,
          ),
        lines: (network, filters) =>
          allRecords("payroll_lines", network, filters),
      }),
    { keepPreviousData: false },
  );
  const salaryLines = salary.error
    ? null
    : payrollSalaryLines(salary.data, salaryKey);

  const projection = useMemo(() => {
    try {
      return {
        rows: visibleEmployees
          .map((employee) => ({
            employee,
            facts: projectPayrollFacts(
              employee.recordID,
              canReadAttendance ? (attendance.data ?? null) : null,
              canReadServices ? (services.data?.deliveries ?? null) : null,
              canReadVisitItems ? (services.data?.visitItems ?? null) : null,
              salaryLines,
            ),
          }))
          .filter((row) =>
            scopedEmployeeId
              ? row.employee.recordID === scopedEmployeeId
              : row.facts.hasFacts,
          ),
        error: null as Error | null,
      };
    } catch (error) {
      return {
        rows: [],
        error:
          error instanceof Error
            ? error
            : new Error("Не удалось прочитать показатели сотрудников"),
      };
    }
  }, [
    visibleEmployees,
    scopedEmployeeId,
    canReadAttendance,
    attendance.data,
    canReadServices,
    services.data,
    canReadVisitItems,
    salaryLines,
  ]);
  const rows = projection.rows;
  const positionNames = useMemo(
    () =>
      new Map(
        (positions.data ?? []).map((row) => [
          row.recordID,
          String(row.name ?? row.code ?? row.recordID),
        ]),
      ),
    [positions.data],
  );
  const loading = Boolean(
    (canReadEmployees && !employees.data && !employees.error) ||
    (canReadPositions && !positions.data && !positions.error) ||
    (canReadPeriods && !periods.data && !periods.error) ||
    (canReadAttendance && !attendance.data && !attendance.error) ||
    (canReadServices && !services.data && !services.error) ||
    (salaryKey && !salaryLines && !salary.error),
  );
  const sourceErrors = [
    positions.error,
    periods.error,
    dailyPeriod.error,
    attendance.error,
    services.error,
    salary.error,
  ].filter((error): error is Error => error instanceof Error);
  const retry = () => {
    void employees.mutate();
    void positions.mutate();
    void periods.mutate();
    void attendance.mutate();
    void services.mutate();
    void salary.mutate();
  };

  if (!canReadEmployees)
    return (
      <Alert>
        <AlertTitle>Нет доступа к сотрудникам</AlertTitle>
        <AlertDescription>
          Отчёт по сотрудникам недоступен для этой роли.
        </AlertDescription>
      </Alert>
    );
  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader>
          <CardTitle>Начисления по сотрудникам</CardTitle>
          <CardDescription>
            Фактические услуги и табель за день или сохранённый зарплатный
            период. Зарплата отображается только из активного расчёта периода.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
            <Field>
              <FieldLabel htmlFor="payroll-view">Период</FieldLabel>
              <Select value={viewId} onValueChange={setViewId}>
                <SelectTrigger id="payroll-view" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="day">Один день</SelectItem>
                    {requestedPeriod && periods.data && !selectedPeriod ? (
                      <SelectItem value={viewId} disabled>
                        Период недоступен
                      </SelectItem>
                    ) : null}
                    {(periods.data ?? []).map((row) => (
                      <SelectItem key={row.recordID} value={row.recordID}>
                        {dateLabel(row.period_from)} —{" "}
                        {dateLabel(row.period_to)} ·{" "}
                        {row.state === "closed" ? "закрыт" : "предварительный"}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="payroll-date">Дата</FieldLabel>
              <DatePicker
                timeZone={timeZone}
                id="payroll-date"
                value={isPeriod ? from : date}
                disabled={requestedPeriod}
                onChange={(value) => setDate(value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="payroll-branch">Филиал</FieldLabel>
              <Select
                value={branchId || "all"}
                onValueChange={(value) =>
                  setBranchId?.(value === "all" ? "" : value)
                }
              >
                <SelectTrigger id="payroll-branch" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">Вся доступная сеть</SelectItem>
                    {branches.map((branch) => (
                      <SelectItem key={branch.recordID} value={branch.recordID}>
                        {String(branch.name ?? branch.recordID)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="payroll-position">Должность</FieldLabel>
              <Select
                value={positionId}
                onValueChange={(value) => {
                  setPositionId(value);
                  setEmployeeId("all");
                }}
                disabled={!canReadPositions}
              >
                <SelectTrigger id="payroll-position" className="w-full">
                  <SelectValue placeholder="Все должности" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">Все должности</SelectItem>
                    {(positions.data ?? []).map((row) => (
                      <SelectItem key={row.recordID} value={row.recordID}>
                        {String(row.name ?? row.code ?? row.recordID)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="payroll-employee">Сотрудник</FieldLabel>
              <Select
                value={scopedEmployeeId || "all"}
                onValueChange={setEmployeeId}
              >
                <SelectTrigger id="payroll-employee" className="w-full">
                  <SelectValue placeholder="Все сотрудники" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">Все сотрудники</SelectItem>
                    {visibleEmployees.map((row) => (
                      <SelectItem key={row.recordID} value={row.recordID}>
                        {String(row.full_name ?? row.recordID)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      {!range && (periods.data || !requestedPeriod) ? (
        <ErrorState
          error={
            requestedPeriod
              ? "Период больше недоступен. Выберите другой период или день."
              : "Укажите корректную дату"
          }
        />
      ) : null}
      {employees.error instanceof Error ? (
        <ErrorState error={employees.error.message} onRetry={retry} />
      ) : null}
      {sourceErrors.length ? (
        <ErrorState
          error={`Часть источников не загрузилась: ${sourceErrors.map((error) => error.message).join("; ")}`}
          onRetry={retry}
        />
      ) : null}
      {projection.error ? (
        <ErrorState error={projection.error.message} onRetry={retry} />
      ) : null}
      {!canReadPositions ||
      !canReadAttendance ||
      !canReadServices ||
      !canReadVisitItems ||
      !canReadPeriods ||
      !canReadSalary ? (
        <Alert>
          <AlertTitle>Часть показателей недоступна</AlertTitle>
          <AlertDescription>
            Недоступные по вашей роли источники показаны прочерком; доступные
            факты остаются видны.
          </AlertDescription>
        </Alert>
      ) : null}
      {isPeriod && !activeRunId ? (
        <Alert>
          <AlertTitle>Расчёта зарплаты ещё нет</AlertTitle>
          <AlertDescription>
            В этом периоде не выбран активный расчёт. Начисление не заменяется
            оценкой по услугам.
          </AlertDescription>
        </Alert>
      ) : null}
      {!requestedPeriod &&
      range &&
      canReadPeriods &&
      canReadSalary &&
      periods.data &&
      !periods.error &&
      !dailyPeriod.error &&
      !activeRunId ? (
        <Alert>
          <AlertTitle>Дневная зарплата не рассчитана</AlertTitle>
        </Alert>
      ) : null}
      {loading &&
      !employees.error &&
      !sourceErrors.length &&
      !projection.error &&
      (range || requestedPeriod) ? (
        <LoadingState label="Загружаем факты сотрудников…" />
      ) : null}
      {!loading &&
      !employees.error &&
      !sourceErrors.length &&
      !projection.error &&
      range &&
      !rows.length ? (
        <EmptyState
          title="За выбранное время нет подтверждённых фактов"
          description="Проверьте дату, филиал или сотрудника."
        />
      ) : null}
      {!loading &&
      !employees.error &&
      !sourceErrors.length &&
      !projection.error &&
      range &&
      rows.length ? (
        <Card>
          <CardHeader>
            <CardTitle>По сотрудникам</CardTitle>
            <CardDescription>
              Услуги — факты оказания за местную дату филиала с учётом сторно;
              стоимость — цена полностью оказанных строк визита, не выручка.
              Часы — утверждённый фактический табель. Начислено — сохранённый
              расчёт, не выплата.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground md:hidden">
              Таблицу можно прокрутить в сторону.
            </p>
            <Table className="min-w-[760px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Сотрудник</TableHead>
                  <TableHead>Должность</TableHead>
                  <TableHead className="text-right">Услуг, нетто</TableHead>
                  <TableHead className="text-right">Часы, утв.</TableHead>
                  <TableHead className="text-right">Стоимость услуг</TableHead>
                  <TableHead className="text-right">Начислено</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map(({ employee, facts }) => (
                  <TableRow key={employee.recordID}>
                    <TableCell className="max-w-48 whitespace-normal font-medium">
                      {String(employee.full_name ?? employee.recordID)}
                    </TableCell>
                    <TableCell className="max-w-40 whitespace-normal">
                      {positionNames.get(String(employee.position_id)) ?? "—"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {quantityLabel(facts.serviceQuantity)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {quantityLabel(facts.approvedHours)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(facts.serviceAmountMinor?.toString())}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(facts.salaryMinor?.toString())}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {rows.some(
              (row) =>
                row.facts.hasUnapprovedAttendance ||
                row.facts.hasDuplicateAttendance ||
                row.facts.incompleteServiceAmount,
            ) ? (
              <p className="text-sm text-muted-foreground">
                «—» в стоимости означает неполную строку оказания или отсутствие
                права прочитать цену; часы включают только утверждённый табель.
                Неподтверждённые записи табеля не суммируются, а повторная дата
                табеля не считается дважды.
              </p>
            ) : null}
            <Button variant="outline" className="self-start" onClick={retry}>
              Обновить данные
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
