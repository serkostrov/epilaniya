import { payrollDateRange, type PayrollView } from "./payroll-model";

type Issue = { code: string; message: string };
type State = "available" | "missing" | "incomplete" | "error";
export type ReconciliationSide = {
  state: State;
  amountMinor: string | null;
  dateFrom: string;
  dateTo: string;
  coverage: { complete: boolean };
  issues: Issue[];
};
export type ReconciliationTotal = {
  state: State;
  amountMinor: string | null;
  coverage: { complete: boolean; availableRows: number; totalRows: number };
  issues: Issue[];
};
export type ReconciliationRow = {
  employeeId: string;
  employeeName: string;
  branchId: string;
  source: ReconciliationSide;
  crm: ReconciliationSide;
  differenceMinor: string | null;
};
export type PayrollReconciliation = {
  dateFrom: string;
  dateTo: string;
  rows: ReconciliationRow[];
  source: ReconciliationTotal;
  crm: ReconciliationTotal;
  capturedAt: string;
};
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const amount = (x: unknown) =>
  x === null || (typeof x === "string" && /^-?\d+$/.test(x));
const validIssues = (x: unknown) =>
  Array.isArray(x) &&
  x.every(
    (i) =>
      object(i) && typeof i.code === "string" && typeof i.message === "string",
  );
const state = (x: unknown) =>
  ["available", "missing", "incomplete", "error"].includes(x as string);
const validDateRange = (from: unknown, to: unknown) =>
  typeof from === "string" &&
  typeof to === "string" &&
  payrollDateRange("period", from, to) !== null;
function side(x: unknown): x is ReconciliationSide {
  return (
    object(x) &&
    state(x.state) &&
    amount(x.amountMinor) &&
    validDateRange(x.dateFrom, x.dateTo) &&
    object(x.coverage) &&
    typeof x.coverage.complete === "boolean" &&
    validIssues(x.issues) &&
    (x.state !== "available" ||
      (x.amountMinor !== null && x.coverage.complete === true)) &&
    ((x.state !== "missing" && x.state !== "error") || x.amountMinor === null)
  );
}
function total(x: unknown, count: number): x is ReconciliationTotal {
  if (
    !object(x) ||
    !state(x.state) ||
    !amount(x.amountMinor) ||
    !validIssues(x.issues) ||
    !object(x.coverage)
  )
    return false;
  const c = x.coverage;
  return (
    typeof c.complete === "boolean" &&
    Number.isSafeInteger(c.availableRows) &&
    Number.isSafeInteger(c.totalRows) &&
    (c.availableRows as number) >= 0 &&
    (c.availableRows as number) <= count &&
    c.totalRows === count
  );
}
export function parsePayrollReconciliation(x: unknown): PayrollReconciliation {
  if (
    !object(x) ||
    !validDateRange(x.dateFrom, x.dateTo) ||
    !Array.isArray(x.rows) ||
    !total(x.source, x.rows.length) ||
    !total(x.crm, x.rows.length) ||
    typeof x.capturedAt !== "string" ||
    !Number.isFinite(Date.parse(x.capturedAt))
  )
    throw new Error("Сервер вернул неполные данные сверки. Повторите запрос.");
  for (const row of x.rows) {
    if (
      !object(row) ||
      typeof row.employeeId !== "string" ||
      typeof row.employeeName !== "string" ||
      typeof row.branchId !== "string" ||
      !side(row.source) ||
      !side(row.crm) ||
      !amount(row.differenceMinor)
    )
      throw new Error(
        "Сервер вернул неполные данные сверки. Повторите запрос.",
      );
    const comparable =
      row.source.state === "available" &&
      row.crm.state === "available" &&
      row.source.dateFrom === row.crm.dateFrom &&
      row.source.dateTo === row.crm.dateTo;
    if (
      row.differenceMinor !== null &&
      (!comparable ||
        BigInt(row.crm.amountMinor!) - BigInt(row.source.amountMinor!) !==
          BigInt(row.differenceMinor as string))
    )
      throw new Error(
        "Сервер вернул неполные данные сверки. Повторите запрос.",
      );
  }
  for (const key of ["source", "crm"] as const) {
    const summary = x[key] as ReconciliationTotal;
    if (
      summary.coverage.complete &&
      x.rows.some(
        (row) => (row as ReconciliationRow)[key].state !== "available",
      )
    )
      throw new Error(
        "Сервер вернул неполные данные сверки. Повторите запрос.",
      );
  }
  return x as PayrollReconciliation;
}
export function reconciliationPath(input: {
  networkId: string;
  branchId: string;
  employeeId: string;
  view: PayrollView;
  dateFrom: string;
  dateTo: string;
}) {
  const range = payrollDateRange(input.view, input.dateFrom, input.dateTo);
  if (!range || !input.networkId) return null;
  const query = new URLSearchParams({
    networkId: input.networkId,
    view: input.view,
    ...range,
  });
  if (input.branchId) query.set("branchId", input.branchId);
  if (input.employeeId) query.set("employeeId", input.employeeId);
  return `/v1/payroll/reconciliation?${query}`;
}
export function exactMinorMoney(value: string | null): string {
  if (value === null) return "—";
  const n = BigInt(value),
    absolute = n < 0n ? -n : n;
  return `${n < 0n ? "−" : ""}${new Intl.NumberFormat("ru-RU").format(absolute / 100n)},${(absolute % 100n).toString().padStart(2, "0")} ₽`;
}
