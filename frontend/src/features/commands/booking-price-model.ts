import { decimalToMinor } from "@/lib/format";
import { bookingQuantityUnits } from "./booking-duration-model";
import type { BookingService } from "./booking-services-model";
import type { Draft } from "./schema-model";

const present = (value: unknown) =>
  value !== undefined && value !== null && value !== "";

/** Draft discounts are percentages; client discounts are already basis points. */
function draftDiscount(value: unknown): bigint | undefined {
  if (!present(value)) return undefined;
  const result = BigInt(decimalToMinor(String(value)));
  if (result > 10000n) throw new Error("Invalid discount");
  return result;
}

function clientDiscount(value: unknown): bigint {
  if (!present(value)) return 0n;
  const text = String(value);
  if (!/^\d+$/.test(text)) throw new Error("Invalid client discount");
  const result = BigInt(text);
  if (result > 10000n) throw new Error("Invalid client discount");
  return result;
}

/** Returns undefined until every input needed to calculate the service value is known. */
export function bookingPriceMinor(
  items: Draft[],
  services: BookingService[] | undefined,
  discountBps: unknown,
  clientDiscountBps: unknown,
  clientReady: boolean,
): string | undefined {
  if (!clientReady || !services || !items.length) return undefined;
  try {
    const globalDiscount = draftDiscount(discountBps);
    const personalDiscount = clientDiscount(clientDiscountBps);
    const catalog = new Map(services.map((service) => [service.id, service]));
    let total = 0n;
    for (const item of items) {
      const service = catalog.get(String(item.serviceId ?? ""));
      const price = service?.priceMinor;
      const quantity = bookingQuantityUnits(
        present(item.quantity) ? item.quantity : undefined,
      );
      const itemDiscount = draftDiscount(item.discountBps);
      if (!price || !/^(0|[1-9]\d{0,14})$/.test(price) || !quantity)
        return undefined;
      const gross = (BigInt(price) * quantity + 5000n) / 10000n;
      const discount = itemDiscount ?? globalDiscount ?? personalDiscount;
      total += (gross * (10000n - discount) + 5000n) / 10000n;
    }
    return total.toString();
  } catch {
    return undefined;
  }
}
