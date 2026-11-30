import {
  isPayrollOverview,
  payrollDateRange,
  type PayrollOverview,
} from "./payroll-model";

export type MyPayrollPeriod = { dateFrom: string; dateTo: string };
type MyYclientsReport = MyPayrollPeriod & {
  amountMinor: string;
  origin?: "confirmed";
};
export function selectMyPayrollReport(
  latest: MyYclientsReport | null | undefined,
  selected: MyYclientsReport | null | undefined,
) {
  if (selected?.origin === "confirmed") return selected;
  return latest?.origin === "confirmed" ? null : latest;
}
export type MyPayrollResponse = {
  employeeName: string;
  dateFrom: string | null;
  dateTo: string | null;
  periods: MyPayrollPeriod[];
  overview: PayrollOverview;
  yclientsReport?: MyYclientsReport | null;
};
export type MyPayrollFilters = {
  view: "day" | "period";
  period: string;
  from: string;
  to: string;
};
export const latestMyPayrollFilters: MyPayrollFilters = {
  view: "period",
  period: "latest",
  from: "",
  to: "",
};
export function myPayrollPeriodKey(period: MyPayrollPeriod) {
  return `${period.dateFrom}/${period.dateTo}`;
}
function validPeriod(value: unknown): value is MyPayrollPeriod {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const period = value as Record<string, unknown>;
  return (
    typeof period.dateFrom === "string" &&
    typeof period.dateTo === "string" &&
    payrollDateRange("period", period.dateFrom, period.dateTo) !== null
  );
}
function validYclientsReport(value: unknown): value is MyYclientsReport {
  return (
    validPeriod(value) &&
    "amountMinor" in value &&
    typeof value.amountMinor === "string" &&
    /^\d+$/.test(value.amountMinor)
  );
}
export function parseMyPayrollResponse(value: unknown): MyPayrollResponse {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const data = value as Record<string, unknown>;
    if (
      typeof data.employeeName === "string" &&
      ((data.dateFrom === null && data.dateTo === null) ||
        validPeriod({ dateFrom: data.dateFrom, dateTo: data.dateTo })) &&
      Array.isArray(data.periods) &&
      data.periods.every(validPeriod) &&
      isPayrollOverview(data.overview)
    )
      return {
        ...(data as MyPayrollResponse),
        yclientsReport: validYclientsReport(data.yclientsReport)
          ? data.yclientsReport
          : null,
      };
  }
  throw new Error("Сервер вернул неполные данные зарплаты. Повторите запрос.");
}
/** Employee identity is always resolved from the authenticated server session. */
export function myPayrollPath(input: {
  networkId: string;
  branchId: string;
  view: "day" | "period";
  dateFrom?: string;
  dateTo?: string;
}) {
  if (!input.networkId) return null;
  const query = new URLSearchParams({ networkId: input.networkId });
  if (input.branchId) query.set("branchId", input.branchId);
  if (input.dateFrom !== undefined || input.dateTo !== undefined) {
    const range = payrollDateRange(
      input.view,
      input.dateFrom ?? "",
      input.dateTo ?? "",
    );
    if (!range) return null;
    query.set("view", input.view);
    query.set("dateFrom", range.dateFrom);
    query.set("dateTo", range.dateTo);
  } else if (input.view === "day") return null;
  return `/v1/my-payroll?${query}`;
}
/** Defaults are derived from the response; no effect can overwrite a manual date. */
export function myPayrollFilterValue(
  filters: MyPayrollFilters,
  latest?: MyPayrollResponse,
) {
  if (filters.period !== "latest") return filters;
  return { ...filters, from: latest?.dateFrom ?? "", to: latest?.dateTo ?? "" };
}
export function changeMyPayrollFilters(
  current: MyPayrollFilters,
  value: Record<string, string>,
  periods: MyPayrollPeriod[],
): MyPayrollFilters {
  if (!value.period && !value.from && !value.to)
    return { ...latestMyPayrollFilters };
  if (current.view === "day")
    return {
      view: "day",
      period: "custom",
      from: value.from ?? "",
      to: value.from ?? "",
    };
  if (value.period !== current.period) {
    if (value.period === "latest") return { ...latestMyPayrollFilters };
    const period = periods.find(
      (item) => myPayrollPeriodKey(item) === value.period,
    );
    if (period)
      return {
        view: "period",
        period: value.period,
        from: period.dateFrom,
        to: period.dateTo,
      };
  }
  return {
    view: "period",
    period: "custom",
    from: value.from ?? "",
    to: value.to ?? "",
  };
}
/** Unknown payments on even one branch cannot become a zero or partial total. */
export function myPayrollPayouts(overview: PayrollOverview) {
  if (
    !overview.rows.length ||
    overview.rows.some(
      (row) => row.paidMinor === null || row.remainingMinor === null,
    )
  )
    return null;
  return overview.rows.reduce(
    (total, row) => ({
      paidMinor: (BigInt(total.paidMinor) + BigInt(row.paidMinor!)).toString(),
      remainingMinor: (
        BigInt(total.remainingMinor) + BigInt(row.remainingMinor!)
      ).toString(),
    }),
    { paidMinor: "0", remainingMinor: "0" },
  );
}
