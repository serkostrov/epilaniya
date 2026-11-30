import { Temporal } from "@js-temporal/polyfill";
import type { RecordData } from "@/lib/types";

const SCALE = 10_000n;

export function scaled(value: unknown): bigint {
  const text = String(value ?? "");
  if (!/^-?\d+(?:\.\d{1,4})?$/.test(text))
    throw new Error("Некорректное количество в финансовом источнике");
  const negative = text.startsWith("-");
  const [whole, fraction = ""] = (negative ? text.slice(1) : text).split(".");
  const result = BigInt(whole) * SCALE + BigInt(fraction.padEnd(4, "0"));
  return negative ? -result : result;
}

export function scaledLabel(value: bigint): string {
  const absolute = value < 0n ? -value : value;
  const whole = absolute / SCALE;
  const fraction = String(absolute % SCALE)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${value < 0n ? "−" : ""}${whole}${fraction ? `,${fraction}` : ""}`;
}

function minor(value: unknown): bigint {
  if (!/^-?\d+$/.test(String(value ?? "")))
    throw new Error("Некорректная сумма в финансовом источнике");
  return BigInt(String(value));
}

function inLocalPeriod(
  record: RecordData,
  field: string,
  from: string,
  to: string,
  zones: Map<string, string>,
): boolean {
  const zone = zones.get(String(record.branch_id ?? ""));
  if (!zone) throw new Error("Не найден часовой пояс филиала источника");
  const day = Temporal.Instant.from(String(record[field]))
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .toString();
  return day >= from && day <= to;
}

export type EmployeeFinanceRow = {
  employee: RecordData;
  services: bigint | null;
  approvedHours: bigint | null;
  salesMinor: bigint | null;
  salaryMinor: bigint | null;
};

export type PositionFinanceRow = {
  positionId: string;
  employees: number;
  services: bigint | null;
  approvedHours: bigint | null;
  salesMinor: bigint | null;
  salaryMinor: bigint | null;
};

const sumIfKnown = (left: bigint | null, right: bigint | null) =>
  left === null || right === null ? null : left + right;

export function summarizePositions(
  rows: EmployeeFinanceRow[],
): PositionFinanceRow[] {
  const result = new Map<string, PositionFinanceRow>();
  for (const row of rows) {
    const positionId = String(row.employee.position_id ?? "");
    const prior = result.get(positionId);
    if (!prior) {
      result.set(positionId, {
        positionId,
        employees: 1,
        services: row.services,
        approvedHours: row.approvedHours,
        salesMinor: row.salesMinor,
        salaryMinor: row.salaryMinor,
      });
      continue;
    }
    prior.employees += 1;
    prior.services = sumIfKnown(prior.services, row.services);
    prior.approvedHours = sumIfKnown(prior.approvedHours, row.approvedHours);
    prior.salesMinor = sumIfKnown(prior.salesMinor, row.salesMinor);
    prior.salaryMinor = sumIfKnown(prior.salaryMinor, row.salaryMinor);
  }
  return [...result.values()];
}

export function summarizeEmployees(input: {
  employees: RecordData[];
  deliveries?: RecordData[];
  attendance?: RecordData[];
  sales?: RecordData[];
  payrollLines?: RecordData[];
  from: string;
  to: string;
  branchId: string;
  branchZones: Map<string, string>;
}): EmployeeFinanceRow[] {
  const rows: EmployeeFinanceRow[] = input.employees.map((employee) => ({
    employee,
    services: input.deliveries === undefined ? null : 0n,
    approvedHours: null,
    salesMinor: input.sales === undefined ? null : 0n,
    salaryMinor: input.payrollLines === undefined ? null : 0n,
  }));
  const byId = new Map(rows.map((row) => [row.employee.recordID, row]));
  const inBranch = (record: RecordData) =>
    !input.branchId || record.branch_id === input.branchId;
  for (const delivery of input.deliveries ?? []) {
    if (
      !inBranch(delivery) ||
      !inLocalPeriod(
        delivery,
        "occurred_at",
        input.from,
        input.to,
        input.branchZones,
      )
    )
      continue;
    const row = byId.get(String(delivery.employee_id));
    if (row)
      row.services! +=
        (delivery.reverses_id ? -1n : 1n) * scaled(delivery.quantity);
  }
  const seenAttendance = new Set<string>();
  for (const entry of input.attendance ?? []) {
    const workDate = String(entry.work_date ?? "");
    if (
      !inBranch(entry) ||
      workDate < input.from ||
      workDate > input.to ||
      !entry.approved_by
    )
      continue;
    const row = byId.get(String(entry.employee_id));
    if (row) {
      const key = `${row.employee.recordID}/${String(entry.branch_id)}/${workDate}`;
      if (seenAttendance.has(key))
        throw new Error(
          "Найдены повторные утверждённые табели за один день. Проверьте исходные записи.",
        );
      seenAttendance.add(key);
      row.approvedHours = (row.approvedHours ?? 0n) + scaled(entry.hours);
    }
  }
  for (const sale of input.sales ?? []) {
    if (
      !inBranch(sale) ||
      sale.state !== "posted" ||
      !inLocalPeriod(sale, "sold_at", input.from, input.to, input.branchZones)
    )
      continue;
    const row = byId.get(String(sale.seller_id));
    if (row) row.salesMinor! += minor(sale.total_minor);
  }
  for (const line of input.payrollLines ?? []) {
    if (!inBranch(line)) continue;
    const row = byId.get(String(line.employee_id));
    if (row) row.salaryMinor! += minor(line.amount_minor);
  }
  return rows;
}
