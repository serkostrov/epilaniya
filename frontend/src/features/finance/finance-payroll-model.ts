import type { RecordData } from "@/lib/types";

/** Decimal quantities are stored by the domain with four fractional digits. */
function scaled(value: unknown): bigint | null {
  const match = /^(-?)(\d+)(?:\.(\d{1,4}))?$/.exec(String(value ?? ""));
  if (!match) return null;
  try {
    const amount =
      BigInt(match[2]) * 10000n + BigInt((match[3] ?? "").padEnd(4, "0"));
    return match[1] ? -amount : amount;
  } catch {
    return null;
  }
}

function minor(value: unknown): bigint | null {
  if (!/^-?\d+$/.test(String(value ?? ""))) return null;
  try {
    return BigInt(String(value));
  } catch {
    return null;
  }
}

export function quantityLabel(value: bigint | null): string {
  if (value === null) return "—";
  const abs = value < 0n ? -value : value;
  const whole = abs / 10000n;
  const fraction = String(abs % 10000n)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${value < 0n ? "−" : ""}${whole.toLocaleString("ru-RU")}${fraction ? `,${fraction}` : ""}`;
}

export type PayrollFacts = {
  serviceQuantity: bigint | null;
  serviceAmountMinor: bigint | null;
  approvedHours: bigint | null;
  salaryMinor: bigint | null;
  hasFacts: boolean;
  hasUnapprovedAttendance: boolean;
  hasDuplicateAttendance: boolean;
  incompleteServiceAmount: boolean;
};

/** A payroll amount is displayable only for the still-current saved run. */
export function assertPayrollRunStart(
  period: RecordData,
  run: RecordData,
): void {
  if (
    !["calculated", "closed"].includes(String(period.state)) ||
    String(period.active_run_id ?? "") !== run.recordID ||
    run.period_id !== period.recordID ||
    run.state !== "succeeded"
  )
    throw new Error("Активный расчёт не подтверждён для выбранного периода");
}

export function assertPayrollRunStable(
  period: RecordData,
  current: RecordData,
): void {
  if (
    current.recordID !== period.recordID ||
    current.state !== period.state ||
    String(current.active_run_id ?? "") !== String(period.active_run_id ?? "")
  )
    throw new Error(
      "Расчёт зарплаты изменился во время чтения. Обновите данные.",
    );
}

/**
 * Read-only projection. Salary is never estimated from visits or rates: only
 * saved lines belonging to the selected active payroll run are accepted.
 * The visit-item price is shown only when a whole item was delivered (or
 * reversed) within the selected range, so partial services cannot invent a
 * prorated price.
 */
export function projectPayrollFacts(
  employeeId: string,
  attendance: RecordData[] | null,
  deliveries: RecordData[] | null,
  visitItems: RecordData[] | null,
  payrollLines: RecordData[] | null,
): PayrollFacts {
  const employeeAttendance = attendance?.filter(
    (row) => row.employee_id === employeeId,
  );
  const employeeDeliveries = deliveries?.filter(
    (row) => row.employee_id === employeeId,
  );
  const employeeLines = payrollLines?.filter(
    (row) => row.employee_id === employeeId,
  );
  const approved = employeeAttendance?.filter((row) =>
    Boolean(row.approved_by),
  );
  const seenAttendance = new Set<string>();
  let hasDuplicateAttendance = false;
  for (const row of approved ?? []) {
    const key = `${String(row.branch_id ?? "")}/${String(row.work_date ?? "")}`;
    if (seenAttendance.has(key)) hasDuplicateAttendance = true;
    seenAttendance.add(key);
  }
  let approvedHours: bigint | null = approved?.length ? 0n : null;
  for (const row of approved ?? []) {
    const hours = scaled(row.hours);
    if (hours === null) approvedHours = null;
    else if (approvedHours !== null) approvedHours += hours;
  }
  if (hasDuplicateAttendance) approvedHours = null;

  let serviceQuantity: bigint | null = deliveries ? 0n : null;
  const quantityByItem = new Map<string, bigint>();
  let incompleteServiceAmount =
    visitItems === null && Boolean(employeeDeliveries?.length);
  for (const row of employeeDeliveries ?? []) {
    const quantity = scaled(row.quantity);
    if (quantity === null) {
      serviceQuantity = null;
      incompleteServiceAmount = true;
      continue;
    }
    const signed = row.reverses_id ? -quantity : quantity;
    if (serviceQuantity !== null) serviceQuantity += signed;
    const itemId = String(row.visit_item_id ?? "");
    if (!itemId) incompleteServiceAmount = true;
    else
      quantityByItem.set(itemId, (quantityByItem.get(itemId) ?? 0n) + signed);
  }

  const itemsById = new Map(visitItems?.map((row) => [row.recordID, row]));
  let serviceAmountMinor: bigint | null = visitItems ? 0n : null;
  for (const [itemId, quantity] of quantityByItem) {
    const item = itemsById.get(itemId);
    const fullQuantity = scaled(item?.quantity);
    const fullAmount = minor(item?.final_amount_minor);
    if (
      !item ||
      fullQuantity === null ||
      fullQuantity <= 0n ||
      fullAmount === null ||
      (quantity !== fullQuantity &&
        quantity !== -fullQuantity &&
        quantity !== 0n)
    ) {
      serviceAmountMinor = null;
      incompleteServiceAmount = true;
      continue;
    }
    if (serviceAmountMinor !== null) {
      serviceAmountMinor +=
        quantity === fullQuantity
          ? fullAmount
          : quantity === -fullQuantity
            ? -fullAmount
            : 0n;
    }
  }
  if (incompleteServiceAmount) serviceAmountMinor = null;

  let salaryMinor: bigint | null = employeeLines?.length ? 0n : null;
  for (const row of employeeLines ?? []) {
    const value = minor(row.amount_minor);
    if (value === null) salaryMinor = null;
    else if (salaryMinor !== null) salaryMinor += value;
  }
  return {
    serviceQuantity,
    serviceAmountMinor,
    approvedHours,
    salaryMinor,
    hasFacts: Boolean(
      employeeAttendance?.length ||
      employeeDeliveries?.length ||
      employeeLines?.length,
    ),
    hasUnapprovedAttendance: Boolean(
      employeeAttendance?.some((row) => !row.approved_by),
    ),
    hasDuplicateAttendance,
    incompleteServiceAmount,
  };
}
