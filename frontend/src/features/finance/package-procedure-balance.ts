export type ProcedureLine = {
  clientProductUnitId?: string;
  quantity: string;
  packageAvailableQuantity?: string;
};

export function procedureQuantityUnits(
  value: string,
  allowZero = false,
): bigint {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value))
    throw new Error("Количество: положительное число с точностью до 4 знаков");
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  if (!allowZero && units === 0n)
    throw new Error("Количество должно быть положительным");
  return units;
}

export function procedureQuantityLabel(units: bigint): string {
  const fraction = String(units % 10000n)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${units / 10000n}${fraction ? `,${fraction}` : ""}`;
}

export function packageProcedureBalance(
  unitId: string,
  remainingQuantity: string,
  lines: readonly ProcedureLine[],
) {
  const available = procedureQuantityUnits(remainingQuantity, true);
  const requested = lines
    .filter((line) => line.clientProductUnitId === unitId)
    .reduce((sum, line) => sum + procedureQuantityUnits(line.quantity), 0n);
  return { available, requested, after: available - requested };
}

export function validatePackageProcedureLines(
  lines: readonly ProcedureLine[],
): void {
  const pools = new Map<string, string>();
  for (const line of lines) {
    procedureQuantityUnits(line.quantity);
    if (
      !line.clientProductUnitId ||
      line.packageAvailableQuantity === undefined
    )
      throw new Error("Выберите абонемент и дождитесь проверки остатка");
    const previous = pools.get(line.clientProductUnitId);
    if (
      previous !== undefined &&
      procedureQuantityUnits(previous, true) !==
        procedureQuantityUnits(line.packageAvailableQuantity, true)
    )
      throw new Error(
        "Остаток абонемента изменился. Обновите выбор абонемента",
      );
    pools.set(line.clientProductUnitId, line.packageAvailableQuantity);
  }
  for (const [unitId, remaining] of pools)
    if (packageProcedureBalance(unitId, remaining, lines).after < 0n)
      throw new Error(
        "Недостаточно процедур в абонементе для всех выбранных услуг",
      );
}

/** Package binding never overrides the visit's saved monetary facts. */
export function packageVisitQuantityFields(
  line: Pick<ProcedureLine, "quantity">,
) {
  procedureQuantityUnits(line.quantity);
  return { quantity: line.quantity };
}
