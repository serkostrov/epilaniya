import type { PackageUnit } from "../commands/booking-client-unit-options";
import type { RecordData } from "../../lib/types";
import {
  packageProcedureBalance,
  procedureQuantityUnits,
  validatePackageProcedureLines,
  type ProcedureLine,
} from "./package-procedure-balance";

export type PackageVisitLine = ProcedureLine & {
  key: string;
  serviceId: string;
  visitItemId?: string;
  resourceId?: string;
};

export function packageUnitsForService(
  units: readonly PackageUnit[],
  serviceId: string,
): PackageUnit[] {
  return units.filter((unit) =>
    unit.services.some((service) => service.serviceId === serviceId),
  );
}

/** Resolve the whole visit together so auto selection cannot overdraw a shared pool. */
export function packageVisitAutoSelections(
  lines: readonly PackageVisitLine[],
  units: readonly PackageUnit[],
): Map<string, PackageUnit> {
  const proposed = new Map<string, PackageUnit>();
  const bindings = lines.map((line) => {
    const options = packageUnitsForService(units, line.serviceId);
    const selected = options.find(
      (unit) => unit.unitId === line.clientProductUnitId,
    );
    let unit = selected;
    if (!line.clientProductUnitId) {
      let quantity: bigint;
      try {
        quantity = procedureQuantityUnits(line.quantity);
      } catch {
        return line;
      }
      const sufficient = options.filter(
        (option) =>
          procedureQuantityUnits(option.remainingQuantity, true) >= quantity,
      );
      if (sufficient.length === 1) {
        unit = sufficient[0];
        proposed.set(line.key, unit);
      }
    }
    return {
      ...line,
      clientProductUnitId: unit?.unitId,
    };
  });
  for (const [key, unit] of proposed) {
    try {
      if (
        packageProcedureBalance(unit.unitId, unit.remainingQuantity, bindings)
          .after < 0n
      )
        proposed.delete(key);
    } catch {
      proposed.delete(key);
    }
  }
  return proposed;
}

/** Bind every original service without altering the saved pricing or identity. */
export function packageVisitItemsRequest(
  items: readonly RecordData[],
  lines: readonly PackageVisitLine[],
) {
  if (
    !items.length ||
    items.length !== lines.length ||
    new Set(lines.map((line) => line.visitItemId)).size !== items.length
  )
    throw new Error("Набор услуг записи изменился. Перечитайте визит.");
  validatePackageProcedureLines(lines);
  return items.map((item) => {
    const line = lines.find(
      (candidate) => candidate.visitItemId === item.recordID,
    );
    const quantity = String(item.quantity ?? "1");
    const resourceId = item.resource_id ? String(item.resource_id) : undefined;
    if (
      !line ||
      line.serviceId !== String(item.service_id ?? "") ||
      line.quantity !== quantity ||
      line.resourceId !== resourceId
    )
      throw new Error("Услуги записи изменились. Перечитайте визит.");
    return {
      serviceId: line.serviceId,
      quantity,
      visitItemId: item.recordID,
      ...(resourceId ? { resourceId } : {}),
      clientProductUnitId: line.clientProductUnitId!,
    };
  });
}
