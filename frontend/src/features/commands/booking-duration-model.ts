import type { RecordData } from "@/lib/types";
import { instantToLocal, localToInstant, type Draft } from "./schema-model";
import type { BookingService } from "./booking-services-model";

export function bookingQuantityUnits(value: unknown): bigint | undefined {
  const text = String(value ?? "1");
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,4})?$/.test(text)) return undefined;
  const [whole, fraction = ""] = text.split(".");
  const units = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  return units > 0n ? units : undefined;
}

/** Existing lines use their historical duration; newly selected services use the scoped catalog. */
export function bookingDurationMinutes(
  items: Draft[],
  services: BookingService[] | undefined,
  baseline: RecordData[] = [],
) {
  if (!items.length) return undefined;
  const old = new Map(baseline.map((row) => [row.recordID, row]));
  const catalog = new Map(
    (services ?? []).map((service) => [service.id, service]),
  );
  let total = 0n;
  for (const item of items) {
    const quantity = bookingQuantityUnits(item.quantity);
    if (!item.serviceId || !quantity) return undefined;
    const previous = old.get(String(item.visitItemId ?? ""));
    let numerator: bigint, denominator: bigint;
    if (
      previous?.service_id === item.serviceId &&
      Number.isSafeInteger(Number(previous.duration_minutes)) &&
      Number(previous.duration_minutes) > 0 &&
      bookingQuantityUnits(previous.quantity)
    ) {
      numerator = BigInt(Number(previous.duration_minutes)) * quantity;
      denominator = bookingQuantityUnits(previous.quantity)!;
    } else {
      const minutes = catalog.get(String(item.serviceId))?.durationMinutes;
      if (!Number.isSafeInteger(minutes) || !minutes || minutes <= 0)
        return undefined;
      numerator = BigInt(minutes) * quantity;
      denominator = 10000n;
    }
    if (numerator % denominator) return undefined;
    total += numerator / denominator;
  }
  return total > 0n && total <= 1440n ? Number(total) : undefined;
}

export function bookingAutomaticEnd(
  startsAt: string,
  timeZone: string,
  minutes: number | undefined,
) {
  if (!minutes) return "";
  try {
    const start = Date.parse(localToInstant(startsAt, timeZone));
    return instantToLocal(
      new Date(start + minutes * 60000).toISOString(),
      timeZone,
    );
  } catch {
    return "";
  }
}

export function bookingDurationKey(
  scope: string,
  startsAt: string,
  items: Draft[],
) {
  return JSON.stringify([
    scope,
    startsAt,
    items.map((item) => [
      item.visitItemId,
      item.serviceId,
      String(item.quantity ?? "1"),
      item.discountBps ?? 0,
      item.resourceId ?? "",
      item.clientProductUnitId ?? "",
    ]),
  ]);
}

export function bookingDurationEnd(
  current: string,
  derived: string,
  keyChanged: boolean,
  automatic: boolean,
  disabled = false,
) {
  return disabled
    ? current
    : keyChanged
      ? derived
      : automatic
        ? derived || current
        : current;
}
