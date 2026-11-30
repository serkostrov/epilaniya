export function employeeScheduleHref({
  branchId,
  employeeId,
  date,
}: {
  branchId?: string;
  employeeId?: string;
  date?: string;
} = {}) {
  const params = new URLSearchParams({ tab: "schedule" });
  if (branchId) params.set("branch", branchId);
  if (employeeId) params.set("employee", employeeId);
  if (date) params.set("date", date);
  return `/employees?${params.toString()}`;
}
