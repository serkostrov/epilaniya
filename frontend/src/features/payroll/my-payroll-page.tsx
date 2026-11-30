"use client";

import { useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { PageHeader } from "@/components/shared/page-header";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { dateLabel, money, recordLabel } from "@/lib/format";
import {
  payrollSalaryTotal,
  payrollSourceSnapshotLabel,
  payrollTableRows,
  payrollVisibleIssues,
  type PayrollTableRow,
} from "./payroll-model";
import { usePayrollRead } from "./use-payroll-read";
import {
  changeMyPayrollFilters,
  latestMyPayrollFilters,
  myPayrollFilterValue,
  myPayrollPath,
  myPayrollPayouts,
  myPayrollPeriodKey,
  parseMyPayrollResponse,
  selectMyPayrollReport,
  type MyPayrollFilters,
  type MyPayrollResponse,
} from "./my-payroll-model";

export function MyPayrollPage() {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const { actor } = schema;
  const context = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    actor.employeeId,
    actor.superuser,
    [...actor.roles].sort(),
    [...actor.branches].sort(),
  ]);
  return <MyPayrollRead key={context} context={context} />;
}

function MyPayrollRead({ context }: { context: string }) {
  const { networkId, branchId, branches, timeZone } = useWorkspace();
  const [filters, setFilters] = useState<MyPayrollFilters>({
    ...latestMyPayrollFilters,
  });
  const latest = usePayrollRead<MyPayrollResponse>(
    context,
    myPayrollPath({ networkId, branchId, view: "period" }),
    parseMyPayrollResponse,
  );
  const path =
    filters.period === "latest"
      ? null
      : myPayrollPath({
          networkId,
          branchId,
          view: filters.view,
          dateFrom: filters.from,
          dateTo: filters.to,
        });
  const selected = usePayrollRead<MyPayrollResponse>(
    context,
    path,
    parseMyPayrollResponse,
  );
  const result = filters.period === "latest" ? latest : selected;
  const yclientsReport =
    !latest.error && !result.error
      ? selectMyPayrollReport(
          latest.data?.yclientsReport,
          result.data?.yclientsReport,
        )
      : null;
  const value = myPayrollFilterValue(filters, latest.data);
  const periods = latest.data?.periods ?? [];
  const fields: FilterField[] =
    filters.view === "day"
      ? [{ id: "from", type: "date", label: "Дата" }]
      : [
          {
            id: "period",
            type: "select",
            label: "Период",
            options: [
              { value: "latest", label: "Последний доступный" },
              ...periods.map((period) => ({
                value: myPayrollPeriodKey(period),
                label: `${dateLabel(period.dateFrom)} – ${dateLabel(period.dateTo)}`,
              })),
              { value: "custom", label: "Другие даты" },
            ],
          },
          { id: "from", type: "date", label: "С даты" },
          { id: "to", type: "date", label: "По дату" },
        ];
  const changeView = (view: string) => {
    if (view !== "day" && view !== "period") return;
    if (view === filters.view) return;
    const from =
      value.to || value.from || Temporal.Now.plainDateISO(timeZone).toString();
    setFilters(
      view === "day"
        ? { view, period: "custom", from, to: from }
        : { view, period: "custom", from: value.from, to: value.to },
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader title="Зарплата" />
      {yclientsReport ? (
        <dl className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-xl border bg-card px-4 py-3">
          <dt className="flex min-w-0 flex-col gap-1">
            <span className="font-medium">
              {yclientsReport.origin === "confirmed" ? (
                "Согласованная сумма"
              ) : (
                <>
                  Сумма из <span translate="no">YCLIENTS</span>
                </>
              )}
            </span>
            <span className="text-sm text-muted-foreground">
              {dateLabel(yclientsReport.dateFrom)} –{" "}
              {dateLabel(yclientsReport.dateTo)}
              {" · Мои филиалы"}
            </span>
          </dt>
          <dd className="font-semibold tabular-nums">
            {money(yclientsReport.amountMinor)}
          </dd>
        </dl>
      ) : null}
      <ToggleGroup
        type="single"
        variant="outline"
        value={filters.view}
        onValueChange={changeView}
        aria-label="Диапазон зарплаты"
      >
        <ToggleGroupItem value="day">За день</ToggleGroupItem>
        <ToggleGroupItem value="period">За период</ToggleGroupItem>
      </ToggleGroup>
      <FilterBar
        fields={fields}
        value={{ period: value.period, from: value.from, to: value.to }}
        onChange={(next) =>
          setFilters(changeMyPayrollFilters(filters, next, periods))
        }
      >
        <PageBranchFilter />
      </FilterBar>
      <MyPayrollSummary
        data={result.data}
        loading={result.isLoading || (!result.data && !result.error)}
        error={result.error?.message}
        validationError={
          filters.period !== "latest" && !path
            ? "Проверьте даты периода"
            : undefined
        }
        retry={() => void result.mutate()}
        branchNames={Object.fromEntries(
          branches.map((branch) => [branch.recordID, recordLabel(branch)]),
        )}
      />
    </div>
  );
}

/** Read-only composition also used by stories with entirely fictional data. */
export function MyPayrollSummary({
  data,
  loading,
  error,
  validationError,
  retry,
  branchNames = {},
}: {
  data?: MyPayrollResponse;
  loading?: boolean;
  error?: string;
  validationError?: string;
  retry?: () => void;
  branchNames?: Record<string, string>;
}) {
  const overview = data?.overview;
  const salary = overview ? payrollSalaryTotal(overview) : undefined;
  const rows = overview ? payrollTableRows(overview) : [];
  const payouts = overview ? myPayrollPayouts(overview) : null;
  const snapshot = overview ? payrollSourceSnapshotLabel(overview) : null;
  const columns: DataColumn<PayrollTableRow>[] = [
    {
      key: "branchId",
      label: "Филиал",
      render: (row) => branchNames[row.branchId] ?? "Филиал не указан",
    },
    {
      key: "salaryMinor",
      label: "Зарплата",
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">
          {money(row.salaryMinor)}
        </span>
      ),
    },
    ...(rows.length && rows.every((row) => row.adjustmentsMinor !== null)
      ? [
          {
            key: "adjustmentsMinor",
            label: "Премии и штрафы",
            render: (row: PayrollTableRow) => money(row.adjustmentsMinor),
          },
        ]
      : []),
  ];
  const payoutColumns: DataColumn<PayrollTableRow>[] = [
    columns[0],
    {
      key: "paidMinor",
      label: "Выплачено",
      render: (row) => money(row.paidMinor),
    },
    {
      key: "remainingMinor",
      label: "К выплате",
      render: (row) => money(row.remainingMinor),
    },
  ];
  const issues = overview
    ? payrollVisibleIssues(
        [
          ...overview.issues,
          ...overview.rows.flatMap((row) => row.issues ?? []),
        ],
        false,
        salary?.minor == null,
      ).filter((issue) => issue.code !== "SETTLEMENTS_COVERAGE_REQUIRED")
    : [];
  return (
    <Tabs defaultValue="calculation" className="min-w-0 gap-5">
      <TabsList aria-label="Зарплата">
        <TabsTrigger value="calculation">Расчёт</TabsTrigger>
        <TabsTrigger value="payouts">Выплаты</TabsTrigger>
      </TabsList>
      {validationError ? (
        <Alert variant="destructive">
          <AlertTitle>{validationError}</AlertTitle>
        </Alert>
      ) : error ? (
        <ErrorState error={error} onRetry={retry} />
      ) : loading || !data || !overview ? (
        <LoadingState label="Загружаем зарплату…" />
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-sm font-medium">{data.employeeName}</span>
              <p
                className="text-3xl font-semibold tabular-nums sm:text-4xl"
                aria-label="Сумма зарплаты"
              >
                {salary?.minor == null
                  ? "Сумма не загружена"
                  : money(salary.minor)}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {salary?.provenance === "yclients" ||
                salary?.provenance === "mixed" ? (
                  <Badge variant="outline" translate="no">
                    {salary.provenance === "mixed"
                      ? "CRM + YCLIENTS"
                      : "YCLIENTS"}
                  </Badge>
                ) : null}
                {overview.coverage.calculationComplete !== true ? (
                  <Badge variant="secondary">Предварительно</Badge>
                ) : null}
                {snapshot ? (
                  <span className="text-sm text-muted-foreground">
                    {snapshot}
                  </span>
                ) : salary?.provenance === "yclients" ||
                  salary?.provenance === "mixed" ? (
                  <span className="text-sm text-muted-foreground">
                    Дата среза не загружена
                  </span>
                ) : null}
              </div>
            </div>
            {data.dateFrom && data.dateTo ? (
              <span className="text-sm text-muted-foreground">
                {dateLabel(data.dateFrom)} – {dateLabel(data.dateTo)}
              </span>
            ) : null}
          </div>
          <TabsContent
            value="calculation"
            className="flex min-w-0 flex-col gap-4"
          >
            <div className="min-w-0 rounded-xl border bg-card shadow-sm">
              <DataTable
                columns={columns}
                records={rows}
                caption="Зарплата по филиалам"
                emptyTitle="Данные зарплаты за период не загружены"
                emptyDescription=""
              />
            </div>
            {rows.length ? (
              <Alert>
                <AlertTitle>
                  Детализация по услугам и дням не загружена
                </AlertTitle>
              </Alert>
            ) : null}
            {issues.map((issue) => (
              <Alert key={`${issue.code}:${issue.message}`}>
                <AlertTitle>{issue.message}</AlertTitle>
              </Alert>
            ))}
          </TabsContent>
          <TabsContent value="payouts" className="flex min-w-0 flex-col gap-4">
            {payouts ? (
              <>
                <div className="flex flex-wrap gap-x-8 gap-y-3 text-sm">
                  <span>
                    Выплачено:{" "}
                    <strong className="tabular-nums">
                      {money(payouts.paidMinor)}
                    </strong>
                  </span>
                  <span>
                    К выплате:{" "}
                    <strong className="tabular-nums">
                      {money(payouts.remainingMinor)}
                    </strong>
                  </span>
                </div>
                <div className="min-w-0 rounded-xl border bg-card shadow-sm">
                  <DataTable
                    columns={payoutColumns}
                    records={rows}
                    caption="Выплаты по филиалам"
                  />
                </div>
              </>
            ) : (
              <EmptyState
                title="Данные о выплатах не загружены"
                description=""
              />
            )}
          </TabsContent>
        </>
      )}
    </Tabs>
  );
}
