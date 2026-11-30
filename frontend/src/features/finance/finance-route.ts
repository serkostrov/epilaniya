const payrollDestinations: Record<string, string> = {
  payroll_periods: "periods",
  payroll_lines: "lines",
  payroll_overview: "period",
  analytics: "analytics",
};

export function legacyFinancePayrollTarget(params: URLSearchParams) {
  const destination = payrollDestinations[params.get("tab") ?? ""];
  if (!destination) return null;
  const next = new URLSearchParams(params);
  next.set("tab", destination);
  return `/payroll?${next}`;
}
