"use client";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import type { PayrollView } from "./payroll-model";
import { usePayrollRead } from "./use-payroll-read";
import {
  exactMinorMoney,
  parsePayrollReconciliation,
  reconciliationPath,
  type ReconciliationRow,
  type ReconciliationSide,
  type ReconciliationTotal,
} from "./payroll-reconciliation-model";

const labels = {
  available: "Доступно",
  missing: "Нет данных",
  incomplete: "Неполные данные",
  error: "Ошибка",
} as const;
function Side({ side }: { side: ReconciliationSide | ReconciliationTotal }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <span className="tabular-nums whitespace-nowrap">
        {exactMinorMoney(side.amountMinor)}
      </span>
      <Badge variant="outline">
        {labels[side.state]}
        {!side.coverage.complete && side.state === "available"
          ? ", неполный охват"
          : ""}
      </Badge>
      {"dateFrom" in side ? (
        <span className="text-sm text-muted-foreground">
          {side.dateFrom} – {side.dateTo}
        </span>
      ) : null}
      {side.issues.map((issue, i) => (
        <span key={`${issue.code}-${i}`} className="text-sm text-destructive">
          {issue.message}
        </span>
      ))}
    </div>
  );
}
type TableRow = RecordData & ReconciliationRow;
export function PayrollReconciliationRead({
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
  const { networkId, branchId, identity, branches } = useWorkspace();
  const context = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    employeeId,
    dateFrom,
    dateTo,
    view,
    "reconciliation",
  ]);
  const path = reconciliationPath({
    networkId,
    branchId,
    employeeId,
    dateFrom,
    dateTo,
    view,
  });
  const result = usePayrollRead(context, path, parsePayrollReconciliation);
  const names = Object.fromEntries(
    branches.map((branch) => [branch.recordID, recordLabel(branch)]),
  );
  const rows: TableRow[] = (result.data?.rows ?? []).map((row, index) => ({
    ...row,
    recordID: JSON.stringify([row.employeeId, row.branchId, index]),
    module: "payroll_reconciliation",
    revision: 0,
  }));
  const columns: DataColumn<TableRow>[] = [
    { key: "employeeName", label: "Сотрудник" },
    {
      key: "branchId",
      label: "Филиал",
      render: (row) => names[row.branchId] ?? "—",
    },
    {
      key: "source",
      label: "YCLIENTS",
      render: (row) => <Side side={row.source} />,
    },
    { key: "crm", label: "CRM", render: (row) => <Side side={row.crm} /> },
    {
      key: "differenceMinor",
      label: "Разница CRM − YCLIENTS",
      render: (row) => exactMinorMoney(row.differenceMinor),
    },
  ];
  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      aria-label={heading ?? "Сверка зарплаты"}
    >
      {heading ? <h2 className="text-lg font-semibold">{heading}</h2> : null}
      {!path ? (
        <Alert variant="destructive">
          <AlertTitle>Проверьте даты расчёта</AlertTitle>
        </Alert>
      ) : (
        <>
          {result.data && !result.error ? (
            <div className="flex flex-wrap gap-8" aria-label="Итого сверки">
              <div>
                <strong>YCLIENTS</strong>
                <Side side={result.data.source} />
              </div>
              <div>
                <strong>CRM</strong>
                <Side side={result.data.crm} />
              </div>
            </div>
          ) : null}
          <div className="min-w-0 rounded-xl border bg-card shadow-sm">
            <DataTable
              columns={columns}
              records={rows}
              loading={result.isLoading}
              error={result.error?.message}
              onRetry={() => void result.mutate()}
              caption="Сверка зарплаты по сотрудникам"
              emptyTitle="Данные за период не найдены"
              emptyDescription=""
            />
          </div>
        </>
      )}
    </section>
  );
}
