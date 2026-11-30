"use client";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Temporal } from "@js-temporal/polyfill";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { Field, FieldLabel } from "@/components/ui/field";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Toggle } from "@/components/ui/toggle";
import { PayrollReconciliationRead } from "./payroll-reconciliation";
import { money, dateLabel, recordLabel } from "@/lib/format";
import {
  payrollOverviewPath,
  payrollPeriodFilters,
  payrollComparisonPeriods,
  payrollCanRunCommand,
  payrollCalculationInitial,
  parsePayrollOverview,
  payrollTableRows,
  payrollSalaryTotal,
  payrollSourceSnapshotLabel,
  payrollVisibleIssues,
  type PayrollOverview,
  type PayrollTableRow,
  type PayrollView,
} from "./payroll-model";
import { usePayrollRead } from "./use-payroll-read";
import { PayrollPayout, PayrollPayoutRecovery } from "./payroll-payout";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

export function PayrollOverviewTable({
  data,
  loading,
  error,
  retry,
  branchNames = {},
  view = "period",
  renderActions,
}: {
  data?: PayrollOverview;
  loading?: boolean;
  error?: string;
  retry?: () => void;
  branchNames?: Record<string, string>;
  view?: PayrollView;
  renderActions?: (row: PayrollTableRow) => ReactNode;
}) {
  const rows = data ? payrollTableRows(data) : [];
  const sourceSnapshotLabel = data ? payrollSourceSnapshotLabel(data) : null;
  const columns: DataColumn<PayrollTableRow>[] = [
    {
      key: "employeeName",
      label: "Сотрудник",
      render: (row) => {
        const issues = Array.isArray(row.issues)
          ? payrollVisibleIssues(row.issues, false, row.salaryMinor === null)
          : [];
        return (
          <div className="min-w-48">
            <span>{row.employeeName}</span>
            {row.segmentProvenance &&
            row.segmentDateFrom &&
            row.segmentDateTo ? (
              <div className="mt-1 text-sm text-muted-foreground">
                {row.segmentProvenance === "ledger"
                  ? "Ведомость"
                  : row.segmentProvenance === "preview"
                    ? "Расчёт CRM"
                    : "YCLIENTS"}
                : {row.segmentDateFrom} – {row.segmentDateTo}
              </div>
            ) : null}
            {issues.length ? (
              <ul className="mt-1 flex flex-col gap-1 text-sm text-destructive">
                {issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>{issue.message}</li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      },
    },
    {
      key: "branchId",
      label: "Филиал",
      render: (row) => branchNames[row.branchId] ?? "—",
    },
    ...(rows.some((row) => row.days !== undefined && row.days !== null)
      ? [{ key: "days", label: "Дни" }]
      : []),
    ...(rows.some((row) => row.hours !== undefined && row.hours !== null)
      ? [{ key: "hours", label: "Часы" }]
      : []),
    {
      key: "salaryMinor",
      label: view === "settlements" ? "Начислено" : "Зарплата",
      render: (row) => (
        <div className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums whitespace-nowrap">
            {money(row.salaryMinor)}
          </span>
          {row.salaryProvenance === "yclients" ||
          row.salaryProvenance === "mixed" ? (
            <Badge variant="outline" translate="no">
              {row.salaryProvenance === "mixed" ? "CRM + YCLIENTS" : "YCLIENTS"}
            </Badge>
          ) : null}
        </div>
      ),
    },
    ...[
      ["adjustmentsMinor", "Премии и штрафы"],
      ["paidMinor", "Выплачено"],
      ["remainingMinor", "К выплате"],
    ].map(([key, label]) => ({
      key,
      label,
      render: (row: PayrollTableRow) => (
        <span className="tabular-nums whitespace-nowrap">
          {money(row[key])}
        </span>
      ),
    })),
    ...(renderActions && !data?.coverage.segmented
      ? [
          {
            key: "actions",
            label: "Действия",
            render: (row: PayrollTableRow) =>
              row.recordID === "payroll-totals" ? null : renderActions(row),
          },
        ]
      : []),
  ];
  const salaryTotal = data ? payrollSalaryTotal(data) : undefined;
  const withTotals: PayrollTableRow[] =
    data?.coverage.segmented !== true &&
    !data?.rows.some((row) => row.segmentProvenance === "yclients") &&
    rows.length &&
    (data?.totals ||
      (salaryTotal?.minor !== null && salaryTotal?.minor !== undefined))
      ? [
          ...rows,
          {
            ...(data?.totals ?? {
              accruedMinor: null,
              adjustmentsMinor: null,
              paidMinor: null,
              remainingMinor: null,
            }),
            salaryMinor: salaryTotal?.minor ?? null,
            salaryProvenance: salaryTotal?.provenance ?? "missing",
            recordID: "payroll-totals",
            module: "payroll_overview",
            revision: 0,
            employeeName: "Итого",
            branchId: "",
          },
        ]
      : rows;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {sourceSnapshotLabel && data && !error ? (
        <div className="flex justify-end">
          <Badge variant="outline" translate="no">
            {sourceSnapshotLabel}
          </Badge>
        </div>
      ) : null}
      {data?.coverage.segmented ? (
        <Alert>
          <AlertTitle>
            Суммы показаны отдельно по источникам и датам; общий итог не
            рассчитан.
          </AlertTitle>
        </Alert>
      ) : null}
      {data?.issues
        .filter((issue) =>
          [
            "SOURCE_RANGE_INCOMPLETE",
            "PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED",
            "PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE",
            "SOURCE_EMPLOYEE_SCOPE_BOUNDARY",
            "SOURCE_SNAPSHOT_AMBIGUOUS",
            "PARTIAL_PAYROLL_PERIOD",
            "PAYROLL_RUN_MISSING",
            "PAYROLL_RUN_NOT_READY",
            "PAYROLL_RUN_SCOPE_INCOMPLETE",
            "PAYROLL_PERIOD_OVERLAP",
          ].includes(issue.code),
        )
        .map((issue, index) => (
          <Alert key={`${issue.code}-${index}`}>
            <AlertTitle>{issue.message}</AlertTitle>
          </Alert>
        ))}
      <div className="min-w-0 rounded-xl border bg-card shadow-sm">
        <DataTable
          columns={columns}
          records={withTotals}
          loading={loading}
          error={error}
          onRetry={retry}
          caption={
            view === "settlements"
              ? "Взаиморасчёты по сотрудникам"
              : "Расчёт зарплат по сотрудникам"
          }
          emptyTitle={
            data?.coverage.complete === false
              ? "Нет подтверждённых данных за период"
              : "Начисления за период не найдены"
          }
          emptyDescription=""
        />
      </div>
      {data && !error ? (
        <p className="text-sm text-muted-foreground">
          Получено: {dateLabel(data.capturedAt, "UTC", true)}
        </p>
      ) : null}
    </div>
  );
}

function PayrollOverviewRead({
  view,
  dateFrom,
  dateTo,
  employeeId,
  heading,
}: {
  view: PayrollView;
  dateFrom: string;
  dateTo: string;
  employeeId: string;
  heading?: string;
}) {
  const { networkId, branchId, identity, branches, schema } = useWorkspace();
  const [action, setAction] = useState("");
  const path = payrollOverviewPath({
    networkId,
    branchId,
    view,
    dateFrom,
    dateTo,
    employeeId,
  });
  const context = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    view,
    dateFrom,
    dateTo,
    employeeId,
  ]);
  const result = usePayrollRead<PayrollOverview>(
    context,
    path,
    parsePayrollOverview,
    (data) => (data?.coverage.refreshing ? 3000 : 0),
  );
  const branchNames = Object.fromEntries(
    branches.map((branch) => [branch.recordID, recordLabel(branch)]),
  );
  const calculationInitial = payrollCalculationInitial({
    networkId,
    branchId,
    employeeId,
    view,
    dateFrom,
    dateTo,
  });
  const canCalculate =
    !result.error &&
    !result.isLoading &&
    calculationInitial !== null &&
    payrollCanRunCommand(schema, result.data, "WF-22");
  const canClose =
    !result.error &&
    !result.isLoading &&
    payrollCanRunCommand(schema, result.data, "WF-23");
  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      aria-label={heading ?? "Расчёт зарплат"}
    >
      {heading ? <h2 className="text-lg font-semibold">{heading}</h2> : null}
      {!path ? (
        <Alert variant="destructive">
          <AlertTitle>Проверьте даты расчёта</AlertTitle>
        </Alert>
      ) : (
        <PayrollOverviewTable
          key={context}
          data={result.data}
          loading={result.isLoading}
          error={result.error?.message}
          retry={() => void result.mutate()}
          branchNames={branchNames}
          view={view}
          renderActions={
            view === "settlements" &&
            !result.error &&
            !result.isLoading &&
            result.data?.coverage.complete === true &&
            result.data?.coverage.payoutReady === true
              ? (row) => (
                  <PayrollPayout
                    row={row}
                    onSuccess={() => void result.mutate()}
                  />
                )
              : undefined
          }
        />
      )}
      {view !== "settlements" && (canCalculate || canClose) ? (
        <div className="flex flex-wrap gap-3">
          {canCalculate ? (
            <Button onClick={() => setAction("WF-22")}>
              Рассчитать зарплату
            </Button>
          ) : null}
          {canClose ? (
            <Button variant="outline" onClick={() => setAction("WF-23")}>
              Закрыть период
            </Button>
          ) : null}
        </div>
      ) : null}
      {view !== "settlements" &&
      action &&
      (action === "WF-22" ? canCalculate : canClose) ? (
        <CommandDialog
          code={action}
          open
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          initial={
            action === "WF-22"
              ? calculationInitial!
              : {
                  periodId: result.data!.rows[0].periodId,
                  runId: result.data!.rows[0].runId,
                }
          }
          onSuccess={() => void result.mutate()}
        />
      ) : null}
    </section>
  );
}

export function PayrollOverviewPanel({
  view,
  employeeId,
}: {
  view: PayrollView;
  employeeId: string;
}) {
  const { networkId, branchId, timeZone, identity } = useWorkspace();
  const params = useSearchParams();
  const employeeControlId = useId();
  const [today, setToday] = useState("");
  const [reconciliation, setReconciliation] = useState(false);
  useEffect(() => {
    setToday(Temporal.Now.plainDateISO(timeZone).toString());
  }, [timeZone]);
  const filters = payrollPeriodFilters(
    new URLSearchParams(params.toString()),
    view,
    today,
  );
  const context = JSON.stringify([identity.userId, networkId, branchId]);
  const updateSearch = (value: Record<string, string>) => {
    const next = new URLSearchParams(window.location.search);
    for (const [key, val] of Object.entries(value)) {
      if (
        val ||
        ((key === "from" || key === "to") &&
          (view === "day" || value.period === "custom"))
      )
        next.set(key, val);
      else next.delete(key);
    }
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${next}`,
    );
  };
  const fields: FilterField[] =
    view === "day"
      ? [{ id: "from", type: "date", label: "Дата" }]
      : [
          {
            id: "period",
            type: "select",
            label: "Период",
            options: [
              { value: "month", label: "Текущий месяц" },
              ...(reconciliation ||
              ["both", "september", "october"].includes(filters.period)
                ? [
                    { value: "both", label: "Оба исторических периода" },
                    ...payrollComparisonPeriods.map((period) => ({
                      value: period.id,
                      label: period.label,
                    })),
                  ]
                : []),
              { value: "custom", label: "Другие даты" },
            ],
          },
        ];
  if (view !== "day" && filters.period !== "both")
    fields.push(
      { id: "from", type: "date", label: "С даты" },
      { id: "to", type: "date", label: "По дату" },
    );
  const changeDates = (value: Record<string, string>) => {
    if (view === "day") {
      updateSearch({ from: value.from ?? "" });
      return;
    }
    if (!value.period) {
      updateSearch({ period: "", from: "", to: "" });
      return;
    }
    if (value.period !== filters.period) {
      updateSearch({
        period: value.period,
        from: "",
        to: "",
      });
    } else
      updateSearch({
        period: "custom",
        from: value.from ?? "",
        to: value.to ?? "",
      });
  };
  return (
    <div className="flex min-w-0 flex-col gap-6 [&_.filter-fields]:min-w-full [&_.filter-actions]:w-full [&_.filter-actions]:items-end">
      {view === "settlements" ? <PayrollPayoutRecovery /> : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="text-sm text-muted-foreground">
          {view === "settlements" ? (
            <p>
              Начисления, выплаты и остаток по сотрудникам. Данные YCLIENTS
              показаны для справки и не являются начислениями CRM.
            </p>
          ) : (
            <p>
              Выберите даты и проверьте расчёт перед созданием и закрытием
              ведомости.
            </p>
          )}
          {view === "settlements" ? (
            <Button
              variant="link"
              className="h-auto px-0"
              onClick={() => {
                const next = new URLSearchParams(window.location.search);
                next.set("tab", "period");
                if (filters.from) next.set("from", filters.from);
                if (filters.to) next.set("to", filters.to);
                if (filters.period === "month") next.set("period", "custom");
                window.history.replaceState(
                  null,
                  "",
                  `${window.location.pathname}?${next}`,
                );
              }}
            >
              Перейти к расчёту ведомости
            </Button>
          ) : null}
        </div>
        <div>
          <Toggle
            variant="outline"
            size="sm"
            pressed={reconciliation}
            onPressedChange={setReconciliation}
          >
            Сверка
          </Toggle>
        </div>
      </div>
      <FilterBar
        fields={fields}
        value={view === "day" ? { from: filters.from } : { ...filters }}
        onChange={changeDates}
      >
        <PageBranchFilter />
        <Field className="min-w-48 gap-1.5">
          <FieldLabel htmlFor={employeeControlId}>Сотрудник</FieldLabel>
          <ReferencePicker
            key={context}
            id={employeeControlId}
            module="employees"
            value={employeeId}
            label="Сотрудник"
            onChange={(employee) =>
              updateSearch({
                employee,
                employeeContext: employee ? context : "",
              })
            }
          />
        </Field>
      </FilterBar>
      {!today ? null : view !== "day" && filters.period === "both" ? (
        payrollComparisonPeriods.map((period) =>
          reconciliation ? (
            <PayrollReconciliationRead
              key={JSON.stringify([
                context,
                employeeId,
                view,
                period.id,
                "reconciliation",
              ])}
              view={view}
              dateFrom={period.dateFrom}
              dateTo={period.dateTo}
              employeeId={employeeId}
              heading={period.label}
            />
          ) : (
            <PayrollOverviewRead
              key={JSON.stringify([context, employeeId, view, period.id])}
              view={view}
              dateFrom={period.dateFrom}
              dateTo={period.dateTo}
              employeeId={employeeId}
              heading={period.label}
            />
          ),
        )
      ) : filters.from || view !== "day" ? (
        reconciliation ? (
          <PayrollReconciliationRead
            view={view}
            dateFrom={filters.from}
            dateTo={filters.to}
            employeeId={employeeId}
          />
        ) : (
          <PayrollOverviewRead
            key={JSON.stringify([
              context,
              employeeId,
              view,
              filters.from,
              filters.to,
            ])}
            view={view}
            dateFrom={filters.from}
            dateTo={filters.to}
            employeeId={employeeId}
          />
        )
      ) : null}
    </div>
  );
}
