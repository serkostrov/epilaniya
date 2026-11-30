import { Temporal } from "@js-temporal/polyfill";
import type { Schema, RecordData } from "../../lib/types";

export type PayrollView = "day" | "period" | "settlements";
export type PayrollAmounts = {
  accruedMinor: string | null;
  adjustmentsMinor: string | null;
  paidMinor: string | null;
  remainingMinor: string | null;
};
export type PayrollRow = PayrollAmounts & {
  employeeId: string;
  employeeName: string;
  branchId: string;
  periodId?: string;
  runId?: string;
  state?: string;
  payoutReady?: boolean;
  segmentDateFrom?: string;
  segmentDateTo?: string;
  segmentProvenance?: "ledger" | "preview" | "yclients";
  calculationProvenance?: "crm" | "yclients_paid" | "mixed";
  days?: string | number;
  hours?: string | number;
  sourceMinor?: string | null;
  differenceMinor?: string | null;
  issues?: { code: string; message: string }[];
};
export type PayrollOverview = {
  rows: PayrollRow[];
  totals: PayrollAmounts | null;
  issues: { code: string; message: string }[];
  coverage: {
    complete: boolean;
    segmented?: boolean;
    calculationComplete?: boolean;
    refreshing?: boolean;
    calculationReady?: boolean;
    closingReady?: boolean;
    comparisonComplete?: boolean;
    payoutReady?: boolean;
    ruleState?: string;
    sourceCapturedAsOf?: string[];
  };
  capturedAt: string;
};
export type PayrollTableRow = RecordData &
  PayrollAmounts & {
    employeeName: string;
    branchId: string;
    salaryMinor: string | null;
    salaryProvenance: PayrollSalaryProvenance;
    segmentDateFrom?: string;
    segmentDateTo?: string;
    segmentProvenance?: "ledger" | "preview" | "yclients";
  };
export type PayrollSalaryProvenance = "crm" | "yclients" | "mixed" | "missing";
export type PayrollSalaryDisplay = {
  minor: string | null;
  provenance: PayrollSalaryProvenance;
};
/** Presentation only: source salary never becomes a CRM accrual. */
export function payrollSalaryDisplay(
  row: Pick<
    PayrollRow,
    | "accruedMinor"
    | "sourceMinor"
    | "segmentProvenance"
    | "calculationProvenance"
  >,
): PayrollSalaryDisplay {
  if (row.accruedMinor !== null && row.segmentProvenance !== "yclients")
    return {
      minor: row.accruedMinor,
      provenance:
        row.calculationProvenance === "yclients_paid"
          ? "yclients"
          : row.calculationProvenance === "mixed"
            ? "mixed"
            : "crm",
    };
  return { minor: null, provenance: "missing" };
}
export function payrollSalaryTotal(
  overview: PayrollOverview,
): PayrollSalaryDisplay {
  if (
    !overview.rows.length ||
    overview.coverage.segmented === true ||
    overview.rows.some((row) => row.segmentProvenance === "yclients")
  )
    return { minor: null, provenance: "missing" };
  const ownTotal = overview.totals?.accruedMinor;
  if (ownTotal !== undefined && ownTotal !== null)
    return { minor: ownTotal, provenance: "crm" };
  if (overview.coverage.calculationComplete === false)
    return { minor: null, provenance: "missing" };
  if (
    overview.issues.some((issue) => issue.code !== "INCOMPLETE_SOURCE_COVERAGE")
  )
    return { minor: null, provenance: "missing" };
  let total = 0n;
  const sources = new Set<PayrollSalaryProvenance>();
  for (const row of overview.rows) {
    const display = payrollSalaryDisplay(row);
    if (display.minor === null) return { minor: null, provenance: "missing" };
    total += BigInt(display.minor);
    sources.add(display.provenance);
  }
  return {
    minor: total.toString(),
    provenance: sources.size > 1 ? "mixed" : [...sources][0],
  };
}
function sourceTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  )
    return false;
  try {
    Temporal.Instant.from(value);
    return true;
  } catch {
    return false;
  }
}
export function payrollSourceSnapshotLabel(
  overview: PayrollOverview,
): string | null {
  if (
    !overview.rows.some(
      (row) => payrollSalaryDisplay(row).provenance === "yclients",
    )
  )
    return null;
  const captured = overview.coverage.sourceCapturedAsOf ?? [];
  if (!captured.length) return null;
  const dates = new Map<string, string>();
  for (const timestamp of captured) {
    const date = Temporal.Instant.from(timestamp)
      .toZonedDateTimeISO("Europe/Volgograd")
      .toPlainDate()
      .toString();
    dates.set(date, timestamp);
  }
  const ordered = [...dates.keys()].sort();
  const format = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Volgograd",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const first = format.format(new Date(dates.get(ordered[0])!));
  const last = format.format(new Date(dates.get(ordered[ordered.length - 1])!));
  return `Срез YCLIENTS: ${first === last ? first : `${first}–${last}`}`;
}
const comparisonIssueCodes = new Set([
  "INCOMPLETE_SOURCE_COVERAGE",
  "SOURCE_PREVIEW_INCOMPLETE",
  "SOURCE_FACTS_REQUIRED",
  "SOURCE_SNAPSHOT_MISSING",
  "SOURCE_CALCULATION_INCOMPLETE",
  "SOURCE_HISTORICAL_COMPARISON_UNAVAILABLE",
  "SOURCE_PERIOD_CONTROL_NOT_DAILY",
]);
export function payrollVisibleIssues(
  issues: NonNullable<PayrollRow["issues"]>,
  showComparison: boolean,
  salaryMissing: boolean,
) {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    if (
      !showComparison &&
      !salaryMissing &&
      comparisonIssueCodes.has(issue.code)
    )
      return false;
    const key = JSON.stringify([issue.code, issue.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
const exactMoney = (value: unknown) =>
  typeof value === "string" && /^-?\d+$/.test(value);
const amounts = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return [
    "accruedMinor",
    "adjustmentsMinor",
    "paidMinor",
    "remainingMinor",
  ].every((key) => row[key] === null || exactMoney(row[key]));
};
const issues = (value: unknown) =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      item && typeof item.code === "string" && typeof item.message === "string",
  );
export function isPayrollOverview(value: unknown): value is PayrollOverview {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>,
    coverage = data.coverage as Record<string, unknown> | undefined;
  return (
    Array.isArray(data.rows) &&
    data.rows.every(
      (row: Record<string, unknown>) =>
        amounts(row) &&
        (row.payoutReady === undefined ||
          typeof row.payoutReady === "boolean") &&
        ["employeeId", "employeeName", "branchId"].every(
          (key) => typeof row[key] === "string",
        ) &&
        ["sourceMinor", "differenceMinor"].every(
          (key) =>
            row[key] === undefined || row[key] === null || exactMoney(row[key]),
        ) &&
        (row.issues === undefined || issues(row.issues)),
    ) &&
    (data.totals === null || amounts(data.totals)) &&
    issues(data.issues) &&
    Boolean(
      coverage &&
      typeof coverage.complete === "boolean" &&
      (coverage.sourceCapturedAsOf === undefined ||
        (Array.isArray(coverage.sourceCapturedAsOf) &&
          coverage.sourceCapturedAsOf.every(sourceTimestamp))),
    ) &&
    typeof data.capturedAt === "string" &&
    Number.isFinite(Date.parse(data.capturedAt))
  );
}
export function parsePayrollOverview(value: unknown): PayrollOverview {
  if (!isPayrollOverview(value))
    throw new Error("Сервер вернул неполные данные расчёта. Повторите запрос.");
  return value;
}
export function readablePayrollModule(schema: Schema, handle: string) {
  return (
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle))
  );
}
export function canReadPayrollOverview(schema: Schema) {
  return ["employees", "payroll_lines", "payroll_periods"].every((handle) =>
    readablePayrollModule(schema, handle),
  );
}
export function payrollDateRange(view: PayrollView, from: string, to: string) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
    (view !== "day" && !/^\d{4}-\d{2}-\d{2}$/.test(to))
  )
    return null;
  try {
    const start = Temporal.PlainDate.from(from, { overflow: "reject" });
    const end =
      view === "day"
        ? start
        : Temporal.PlainDate.from(to, { overflow: "reject" });
    if (
      start.year < 1 ||
      end.year < 1 ||
      Temporal.PlainDate.compare(start, end) > 0
    )
      return null;
    return { dateFrom: start.toString(), dateTo: end.toString() };
  } catch {
    return null;
  }
}

export const payrollComparisonPeriods = [
  {
    id: "september",
    label: "16–30 сентября 2026",
    dateFrom: "2026-09-16",
    dateTo: "2026-09-30",
  },
  {
    id: "october",
    label: "1–14 октября 2026",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-14",
  },
] as const;
export function payrollPeriodFilters(
  params: URLSearchParams,
  view: PayrollView,
  today: string,
) {
  if (view === "day")
    return {
      period: "day",
      from: params.get("from") ?? today,
      to: params.get("from") ?? today,
    };
  if (
    params.has("from") ||
    params.has("to") ||
    params.get("period") === "custom"
  )
    return {
      period: "custom",
      from: params.get("from") ?? "",
      to: params.get("to") ?? "",
    };
  const preset = payrollComparisonPeriods.find(
    (period) => period.id === params.get("period"),
  );
  if (preset)
    return { period: preset.id, from: preset.dateFrom, to: preset.dateTo };
  if (params.get("period") === "both")
    return { period: "both", from: "", to: "" };
  try {
    const date = Temporal.PlainDate.from(today);
    return {
      period: "month",
      from: date.with({ day: 1 }).toString(),
      to: date.with({ day: date.daysInMonth }).toString(),
    };
  } catch {
    return { period: "month", from: "", to: "" };
  }
}
export function payrollTabSearch(params: URLSearchParams, tab: string) {
  const next = new URLSearchParams(params);
  next.set("tab", tab);
  for (const key of ["q", "offset", "limit", "sort", "direction", "status"])
    next.delete(key);
  return next;
}
export function payrollEmployeeInContext(
  params: URLSearchParams,
  context: string,
  contextChanged = false,
) {
  if (
    contextChanged ||
    (params.has("employeeContext") && params.get("employeeContext") !== context)
  )
    return "";
  return params.get("employee") ?? "";
}
export function payrollCanRunCommand(
  schema: Schema,
  data: PayrollOverview | undefined,
  code: "WF-22" | "WF-23",
) {
  if (!schema.permissions.actions.includes(code) || !data) return false;
  if (code === "WF-22")
    return data.coverage.calculationReady === true && data.rows.length > 0;
  return (
    data.coverage.complete === true &&
    data.coverage.closingReady === true &&
    data.rows.length > 0 &&
    data.rows.every(
      (row) =>
        row.state === "calculated" &&
        payrollId(row.periodId) &&
        payrollId(row.runId),
    ) &&
    new Set(data.rows.map((row) => JSON.stringify([row.periodId, row.runId])))
      .size === 1
  );
}
const payrollId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{1,20}$/.test(value) &&
  BigInt(value) > 0n &&
  BigInt(value) <= 9223372036854775807n;

/** Keep the command in the same date, employee and branch scope as its read. */
export function payrollCalculationInitial(input: {
  networkId: string;
  branchId: string;
  employeeId?: string;
  view: PayrollView;
  dateFrom: string;
  dateTo: string;
}) {
  const range = payrollDateRange(input.view, input.dateFrom, input.dateTo);
  if (
    !range ||
    !payrollId(input.networkId) ||
    (input.branchId && !payrollId(input.branchId)) ||
    (input.employeeId && !payrollId(input.employeeId))
  )
    return null;
  return {
    networkId: input.networkId,
    mode: "calculate",
    periodFrom: range.dateFrom,
    periodTo: range.dateTo,
    ...(input.branchId ? { branchIds: [input.branchId] } : {}),
    ...(input.employeeId ? { employeeIds: [input.employeeId] } : {}),
  };
}
export function payrollOverviewPath(input: {
  networkId: string;
  branchId: string;
  view: PayrollView;
  dateFrom: string;
  dateTo: string;
  employeeId?: string;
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
  return `/v1/payroll/overview?${query}`;
}
export function payrollTableRows(overview: PayrollOverview): PayrollTableRow[] {
  return overview.rows.map((row, index) => {
    const display = payrollSalaryDisplay(row);
    return {
      ...row,
      salaryMinor: display.minor,
      salaryProvenance: display.provenance,
      recordID: JSON.stringify([
        row.employeeId,
        row.branchId,
        row.periodId ?? "",
        row.runId ?? "",
        index,
      ]),
      module: "payroll_overview",
      revision: 0,
    };
  });
}

/** A cancellation guard also rejects providers that resolve after AbortSignal. */
export function createPayrollReader<T>(
  fetch: (path: string, signal: AbortSignal) => Promise<T>,
) {
  let active: AbortController | undefined;
  return {
    cancel() {
      active?.abort();
    },
    async read(path: string) {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      try {
        const result = await fetch(path, controller.signal);
        if (controller.signal.aborted)
          throw new DOMException("Запрос отменён", "AbortError");
        return result;
      } catch (error) {
        if (controller.signal.aborted)
          throw new DOMException("Запрос отменён", "AbortError");
        throw error;
      } finally {
        if (active === controller) active = undefined;
      }
    },
  };
}
