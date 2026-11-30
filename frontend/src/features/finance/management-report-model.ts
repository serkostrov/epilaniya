export type AccountingRun = {
  recordID: string;
  period_from: string;
  period_to: string;
  accountingPolicyId: string | null;
  branchIds: string[] | null;
};
export type AccountingResponse = {
  networkId: string;
  branchId: string | null;
  asOf: string;
  runs: AccountingRun[];
  selectedRunId: string | null;
  report: null | {
    revenue_minor: string;
    expenses_minor: string;
    result_minor: string;
    entry_count: number;
    complete: boolean;
  };
};
export function validateAccountingResponse(
  value: AccountingResponse,
  networkId: string,
  branchId: string,
  selected: string,
) {
  if (
    !value ||
    value.networkId !== networkId ||
    value.branchId !== (branchId || null) ||
    !Array.isArray(value.runs) ||
    !value.asOf ||
    value.selectedRunId !== (selected || null)
  )
    throw new Error("Не удалось подтвердить область отчёта.");
  const ids = new Set<string>();
  for (const run of value.runs) {
    if (
      !run.recordID ||
      ids.has(run.recordID) ||
      !run.period_from ||
      !run.period_to ||
      (run.branchIds !== null &&
        (!Array.isArray(run.branchIds) ||
          (branchId && !run.branchIds.includes(branchId))))
    )
      throw new Error("Не удалось подтвердить список расчётов.");
    ids.add(run.recordID);
  }
  if (!selected) {
    if (value.report !== null) throw new Error("Расчёт не выбран.");
    return value;
  }
  const report = value.report;
  if (
    !ids.has(selected) ||
    !report ||
    report.complete !== true ||
    !Number.isSafeInteger(report.entry_count) ||
    report.entry_count < 0 ||
    ![report.revenue_minor, report.expenses_minor, report.result_minor].every(
      (n) => typeof n === "string" && /^-?\d+$/.test(n),
    ) ||
    BigInt(report.revenue_minor) - BigInt(report.expenses_minor) !==
      BigInt(report.result_minor)
  )
    throw new Error("Не удалось подтвердить полный результат расчёта.");
  return value;
}
