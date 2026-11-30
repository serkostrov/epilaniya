import { Temporal } from "@js-temporal/polyfill";
import { api } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { loadBookingRecords } from "./booking-services-loader";

export type BranchSellerOption = { id: string; label: string };
export type BranchSellerResult = {
  scope: string;
  options: BranchSellerOption[];
};
export type BranchSellerContext = {
  scope: string;
  networkId: string;
  branchId: string;
  timeZone: string;
  now?: number;
};
const validId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const active = (value: unknown) => value === true || value === "true";
function validDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  try {
    return Temporal.PlainDate.from(value).toString() === value;
  } catch {
    return false;
  }
}
export function branchSellerOptions(
  assignments: RecordData[],
  employees: RecordData[],
  context: Pick<
    BranchSellerContext,
    "networkId" | "branchId" | "timeZone" | "now"
  >,
): BranchSellerOption[] {
  let day: string;
  try {
    day = Temporal.Instant.fromEpochMilliseconds(context.now ?? Date.now())
      .toZonedDateTimeISO(context.timeZone)
      .toPlainDate()
      .toString();
  } catch {
    throw new Error("Не удалось определить дату в филиале");
  }
  const eligible = new Set(
    assignments
      .filter(
        (row) =>
          row.module === "employee_branches" &&
          row.network_id === context.networkId &&
          row.branch_id === context.branchId &&
          active(row.active) &&
          validId(row.employee_id) &&
          validDate(row.valid_from) &&
          String(row.valid_from) <= day &&
          (!row.valid_to ||
            (validDate(row.valid_to) && String(row.valid_to) >= day)),
      )
      .map((row) => String(row.employee_id)),
  );
  const seen = new Set<string>();
  const options: BranchSellerOption[] = [];
  for (const employee of employees) {
    if (
      employee.module !== "employees" ||
      employee.network_id !== context.networkId ||
      employee.status !== "active" ||
      !validId(employee.recordID) ||
      !eligible.has(employee.recordID)
    )
      continue;
    if (seen.has(employee.recordID))
      throw new Error("Список продавцов изменился. Повторите загрузку.");
    seen.add(employee.recordID);
    options.push({ id: employee.recordID, label: recordLabel(employee) });
  }
  return options.sort(
    (a, b) =>
      a.label.localeCompare(b.label, "ru") ||
      (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0),
  );
}
export async function loadBranchSellers(
  context: BranchSellerContext,
  read: typeof api = api,
): Promise<BranchSellerResult> {
  const [assignments, employees] = await Promise.all([
    loadBookingRecords(
      {
        networkId: context.networkId,
        module: "employee_branches",
        filters: {
          "filter.branch_id": context.branchId,
          "filter.active": "true",
        },
        maxPages: 2,
      },
      read,
    ),
    loadBookingRecords(
      {
        networkId: context.networkId,
        module: "employees",
        filters: { "filter.status": "active" },
        maxPages: 2,
      },
      read,
    ),
  ]);
  return {
    scope: context.scope,
    options: branchSellerOptions(assignments, employees, context),
  };
}
export function currentBranchSellers(
  result: BranchSellerResult | undefined,
  scope: string,
) {
  return result?.scope === scope ? result : undefined;
}
export function branchSellerDefault(
  value: string,
  options: BranchSellerOption[],
  preferredEmployeeId?: string,
  fresh = true,
  disabled = false,
) {
  if (value || disabled || !fresh) return undefined;
  return (
    options.find((option) => option.id === preferredEmployeeId)?.id ??
    options[0]?.id
  );
}
