import type { Schema } from "@/lib/types";
import { readablePayrollModule, type PayrollTableRow } from "./payroll-model";

const id = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const money = (value: unknown): value is string =>
  typeof value === "string" && /^-?\d+$/.test(value);

/** A projected command must include both the mode and its matching branch. */
export function payrollHasMode(schema: Schema, code: string, mode: string) {
  const workflow = schema.workflows.find((item) => item.code === code);
  if (!workflow || !schema.permissions.actions.includes(code)) return false;
  const input = workflow.inputSchema;
  const modes = input.properties?.mode?.enum;
  const alternatives = input.oneOf;
  return (
    Array.isArray(modes) &&
    modes.includes(mode) &&
    Array.isArray(alternatives) &&
    alternatives.some(
      (item) =>
        item &&
        typeof item === "object" &&
        (item as { properties?: { mode?: { const?: unknown } } }).properties
          ?.mode?.const === mode,
    )
  );
}

export function canPayPayrollRow(schema: Schema, row: PayrollTableRow) {
  return (
    payrollHasMode(schema, "WF-30", "payroll_payout") &&
    Boolean(
      schema.workflows.find((item) => item.code === "WF-30")?.inputSchema
        .properties?.accrualBranchId,
    ) &&
    schema.permissions.operations?.includes("payroll_payout") === true &&
    [
      "cash_accounts",
      "finance_categories",
      "employees",
      "payroll_periods",
      "payroll_runs",
      "payroll_lines",
    ].every((module) => readablePayrollModule(schema, module)) &&
    row.state === "closed" &&
    row.payoutReady === true &&
    id(row.employeeId) &&
    id(row.branchId) &&
    id(row.periodId) &&
    id(row.runId) &&
    row.salaryProvenance === "crm" &&
    [
      row.accruedMinor,
      row.adjustmentsMinor,
      row.paidMinor,
      row.remainingMinor,
    ].every(money) &&
    BigInt(row.remainingMinor!) > 0n
  );
}
