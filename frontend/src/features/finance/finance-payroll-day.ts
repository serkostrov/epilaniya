import type { RecordData } from "@/lib/types";

type DayPayrollRequest = {
  mode: "calculate";
  periodId?: string;
  periodFrom?: string;
  periodTo?: string;
  branchIds?: string[];
  employeeIds?: string[];
};

/** Keep day calculations on the existing WF-22 period, never overlap it. */
export function dayPayrollSelection(
  periods: RecordData[] | undefined,
  day: string,
  branchId: string,
  positionId: string,
  employeeId: string,
  visibleEmployeeIds: string[],
): {
  dailyPeriod: RecordData | null;
  overlappingPeriod: RecordData | null;
  request: DayPayrollRequest | null;
} {
  if (!periods || !/^\d{4}-\d{2}-\d{2}$/.test(day))
    return { dailyPeriod: null, overlappingPeriod: null, request: null };
  const dailyPeriod =
    periods.find((row) => row.period_from === day && row.period_to === day) ??
    null;
  const conflictingPeriod =
    periods.find(
      (row) =>
        row.recordID !== dailyPeriod?.recordID &&
        String(row.period_from ?? "") <= day &&
        String(row.period_to ?? "") >= day,
    ) ?? null;
  const overlappingPeriod = conflictingPeriod ?? dailyPeriod;
  if (
    conflictingPeriod ||
    (dailyPeriod && dailyPeriod.state !== "open") ||
    (positionId !== "all" && visibleEmployeeIds.length === 0) ||
    (employeeId !== "all" && !visibleEmployeeIds.includes(employeeId))
  )
    return { dailyPeriod, overlappingPeriod, request: null };
  const employeeIds =
    employeeId !== "all"
      ? [employeeId]
      : positionId !== "all"
        ? visibleEmployeeIds
        : undefined;
  return {
    dailyPeriod,
    overlappingPeriod,
    request: {
      mode: "calculate",
      ...(dailyPeriod
        ? { periodId: dailyPeriod.recordID }
        : { periodFrom: day, periodTo: day }),
      ...(branchId ? { branchIds: [branchId] } : {}),
      ...(employeeIds ? { employeeIds } : {}),
    },
  };
}
