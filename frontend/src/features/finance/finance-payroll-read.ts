import type { RecordData } from "@/lib/types";
import {
  assertPayrollRunStable,
  assertPayrollRunStart,
} from "./finance-payroll-model";

export type PayrollReadContext = {
  actorScope: string;
  networkId: string;
  branchId: string;
  positionId: string;
  employeeId: string;
  viewId: string;
  from: string;
  to: string;
};

export type PayrollSalarySnapshot = {
  key: string;
  lines: RecordData[];
};

type PayrollReader = {
  get: (
    module: "payroll_runs" | "payroll_periods",
    id: string,
    networkId: string,
  ) => Promise<RecordData>;
  lines: (
    networkId: string,
    filters: Record<string, string>,
  ) => Promise<RecordData[]>;
};

/** Only a complete period list can resolve a unique saved daily calculation. */
export function dailyPayrollPeriod(
  periods: readonly RecordData[],
  day: string,
): RecordData | undefined {
  const matches = periods.filter(
    (period) => period.period_from === day && period.period_to === day,
  );
  if (matches.length > 1)
    throw new Error("Найдено несколько расчётов зарплаты за один день");
  return matches[0];
}

export function payrollSalaryKey(
  context: PayrollReadContext,
  period: RecordData,
): string {
  return JSON.stringify([
    "finance-payroll-salary",
    context.actorScope,
    context.networkId,
    context.branchId,
    context.positionId,
    context.employeeId,
    context.viewId,
    context.from,
    context.to,
    period.recordID,
    period.revision,
    period.state,
    period.active_run_id,
  ]);
}

export function payrollSalaryLines(
  snapshot: PayrollSalarySnapshot | undefined,
  key: string | null,
): RecordData[] | null {
  return key && snapshot?.key === key ? snapshot.lines : null;
}

function assertPeriodContext(
  period: RecordData,
  context: PayrollReadContext,
): void {
  if (
    period.network_id !== context.networkId ||
    period.period_from !== context.from ||
    period.period_to !== context.to ||
    (context.viewId === "day" && context.from !== context.to)
  )
    throw new Error("Расчёт не соответствует выбранному периоду и сети");
}

/** GET-only snapshot: the active run is verified again after all lines load. */
export async function readPayrollSalary(
  context: PayrollReadContext,
  period: RecordData,
  reader: PayrollReader,
): Promise<PayrollSalarySnapshot> {
  const expected = { ...period };
  const scope = { ...context };
  assertPeriodContext(expected, scope);
  const runId = expected.active_run_id;
  if (
    !/^[1-9][0-9]*$/.test(expected.recordID) ||
    typeof runId !== "string" ||
    !/^[1-9][0-9]*$/.test(runId)
  )
    throw new Error("Не удалось определить активный расчёт зарплаты");
  const run = await reader.get("payroll_runs", runId, scope.networkId);
  assertPayrollRunStart(expected, run);
  if (run.network_id !== scope.networkId)
    throw new Error("Расчёт не соответствует выбранной сети");
  const lines = await reader.lines(scope.networkId, {
    "filter.payroll_run_id": runId,
    ...(scope.branchId ? { "filter.branch_id": scope.branchId } : {}),
    ...(scope.employeeId ? { "filter.employee_id": scope.employeeId } : {}),
  });
  if (
    lines.some(
      (line) =>
        line.network_id !== scope.networkId ||
        line.payroll_run_id !== runId ||
        (scope.branchId && line.branch_id !== scope.branchId) ||
        (scope.employeeId && line.employee_id !== scope.employeeId),
    )
  )
    throw new Error("Строки расчёта не соответствуют выбранным условиям");
  const current = await reader.get(
    "payroll_periods",
    expected.recordID,
    scope.networkId,
  );
  assertPayrollRunStable(expected, current);
  assertPeriodContext(current, scope);
  if (current.revision !== expected.revision)
    throw new Error(
      "Расчёт зарплаты изменился во время чтения. Обновите данные.",
    );
  return { key: payrollSalaryKey(scope, expected), lines };
}
