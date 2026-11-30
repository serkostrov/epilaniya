import { bookingQuantityUnits } from "@/features/commands/booking-duration-model";
import type { BookingService } from "@/features/commands/booking-services-model";
import type { Draft } from "@/features/commands/schema-model";
import type { RecordData } from "@/lib/types";

export function sumVisitAmounts(values: unknown[]): string | undefined {
  let total = 0n;
  for (const amount of values) {
    const text = String(amount ?? "");
    if (!/^\d+$/.test(text)) return undefined;
    total += BigInt(text);
  }
  return total.toString();
}

export function visitDraftLineAmount(
  price: unknown,
  quantity: unknown,
  discount: unknown = "0",
) {
  const units = bookingQuantityUnits(quantity);
  if (
    !units ||
    !/^\d+$/.test(String(price ?? "")) ||
    !/^\d{1,5}$/.test(String(discount)) ||
    Number(discount) > 10000
  )
    return undefined;
  const gross = (BigInt(String(price)) * units + 5000n) / 10000n;
  return (
    (gross * (10000n - BigInt(String(discount))) + 5000n) /
    10000n
  ).toString();
}

export function draftServiceTotal(
  items: Draft[],
  baseline: RecordData[],
  catalog?: BookingService[],
) {
  return sumVisitAmounts(
    items.map((item) => {
      const saved = baseline.find(
        (line) =>
          line.recordID === item.visitItemId &&
          line.service_id === item.serviceId,
      );
      const quantity = bookingQuantityUnits(item.quantity ?? "");
      const savedQuantity = saved && bookingQuantityUnits(saved.quantity ?? "");
      if (!quantity || (saved && !savedQuantity)) return undefined;
      const current = catalog?.find((service) => service.id === item.serviceId);
      if (
        saved &&
        savedQuantity === quantity &&
        String(saved.discount_bps ?? "0") === String(item.discountBps ?? "0")
      )
        return saved.final_amount_minor;
      return visitDraftLineAmount(
        saved?.base_unit_price_minor ?? current?.priceMinor,
        item.quantity,
        item.discountBps ?? saved?.discount_bps ?? "0",
      );
    }),
  );
}
