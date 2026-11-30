"use client";

import { useId } from "react";
import { useSearchParams } from "next/navigation";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { EmptyState } from "@/components/shared/async-state";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Field, FieldLabel } from "@/components/ui/field";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { dateLabel, recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { payrollDateRange } from "./payroll-model";
import { exactMinorMoney } from "./payroll-reconciliation-model";
import { usePayrollRead } from "./use-payroll-read";

type ReportRow = {
  employeeId: string;
  employeeName: string;
  branchId: string;
  amountMinor: string | null;
  capturedAt: string;
  origin?: "confirmed";
};
type Report = {
  dateFrom: string | null;
  dateTo: string | null;
  rows: ReportRow[];
  missingBranchIds: string[];
  totalMinor: string | null;
};
type TableRow = ReportRow & RecordData;
const fields: FilterField[] = [
  { id: "sourceFrom", type: "date", label: "С даты" },
  { id: "sourceTo", type: "date", label: "По дату" },
];

export function PayrollYclientsReport({ employeeId }: { employeeId: string }) {
  const { identity, networkId, branchId, branches, timeZone, schema } = useWorkspace();
  const employeeControl = useId();
  const search = useSearchParams();
  const from = search.get("sourceFrom") ?? "";
  const to = search.get("sourceTo") ?? "";
  const customDates = Boolean(from || to);
  const range = payrollDateRange("period", from, to);
  const query = new URLSearchParams({ networkId, ...(range ?? {}) });
  if (branchId) query.set("branchId", branchId);
  if (employeeId) query.set("employeeId", employeeId);
  const path = customDates && !range ? null : "/v1/payroll/yclients-report?" + query;
  const employeeContext = JSON.stringify([identity.userId, networkId, branchId]);
  const accessContext = JSON.stringify([employeeContext, schema.actor, schema.permissions]);
  const result = usePayrollRead<Report>(accessContext, path);
  const report = result.error ? undefined : result.data;
  const names = new Map(branches.map(branch => [branch.recordID, recordLabel(branch)]));
  const updateSearch = (values: Record<string, string>) => {
    const next = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    window.history.replaceState(null, "", window.location.pathname + "?" + next);
  };
  const rows: TableRow[] = (report?.rows ?? []).map(row => ({
    ...row,
    recordID: row.branchId + "/" + row.employeeId,
    module: "payroll_yclients_report",
    revision: 0,
  }));
  const hasConfirmed = rows.some(row => row.origin === "confirmed");
  const columns: DataColumn<TableRow>[] = [
    { key: "employeeName", label: "Сотрудник" },
    { key: "branchId", label: "Филиал", render: row => names.get(row.branchId) ?? "—" },
    { key: "amountMinor", label: hasConfirmed ? "Сумма" : "Сумма YCLIENTS", render: row => (
      <span className="whitespace-nowrap tabular-nums">
        {exactMinorMoney(row.amountMinor)}
        {hasConfirmed ? ` · ${row.origin === "confirmed" ? "Согласованная сумма" : "YCLIENTS"}` : null}
      </span>
    ) },
    { key: "capturedAt", label: hasConfirmed ? "Дата" : "Дата выгрузки", render: row => dateLabel(row.capturedAt, timeZone, true) },
  ];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <FilterBar
        fields={fields}
        value={customDates ? { sourceFrom: from, sourceTo: to } : {
          sourceFrom: report?.dateFrom ?? "",
          sourceTo: report?.dateTo ?? "",
        }}
        timeZone={timeZone}
        onChange={updateSearch}
      >
        <PageBranchFilter />
        <Field className="min-w-48 gap-1.5">
          <FieldLabel htmlFor={employeeControl}>Сотрудник</FieldLabel>
          <ReferencePicker
            id={employeeControl}
            module="employees"
            value={employeeId}
            label="Сотрудник"
            onChange={employee => updateSearch({ employee, employeeContext: employee ? employeeContext : "" })}
          />
        </Field>
      </FilterBar>
      {!path ? (
        <EmptyState title="Проверьте даты выгрузки" description="" />
      ) : (
        <>
          {report?.missingBranchIds.length && rows.length ? (
            <Alert>
              <AlertTitle>
                Нет выгрузки за выбранные даты: {report.missingBranchIds.map(id => names.get(id) ?? "Филиал").join(", ")}
              </AlertTitle>
            </Alert>
          ) : null}
          {report?.totalMinor !== null && report?.totalMinor !== undefined ? (
            <p className="text-sm">{hasConfirmed ? "Итого" : "Итого YCLIENTS"} <strong className="tabular-nums">{exactMinorMoney(report.totalMinor)}</strong></p>
          ) : null}
          <div className="min-w-0 rounded-xl border bg-card shadow-sm">
            <DataTable
              columns={columns}
              records={rows}
              loading={result.isLoading}
              error={result.error?.message}
              onRetry={() => void result.mutate()}
              caption={hasConfirmed ? "Зарплата" : "Зарплата по выгрузке YCLIENTS"}
              emptyTitle="За выбранные даты нет выгрузки"
              emptyDescription=""
            />
          </div>
        </>
      )}
    </div>
  );
}
