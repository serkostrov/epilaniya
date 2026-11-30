import { decimalToMinor, minorToDecimal } from "../../lib/format";
import type { RecordData } from "../../lib/types";
import { serviceAmount } from "./visit-payment-plan";

export type VisitPaymentPriceLine = {
  serviceId: string;
  quantity: string;
  price: string;
  discountPercent: string;
  manual: boolean;
  original?: {
    serviceId: string;
    quantity: string;
    baseMinor: string;
    discountPercent: string;
    discountBps: string | null;
    finalMinor: string | null;
  };
};

export function percentToBps(value: string): string {
  const normalized = value.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized))
    throw new Error("Введите скидку от 0 до 100% с точностью до сотых");
  const [whole, fraction = ""] = normalized.split(".");
  const bps = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (bps > 10000n) throw new Error("Введите скидку от 0 до 100%");
  return bps.toString();
}

function bpsToPercent(value: string): string {
  const bps = BigInt(value);
  return `${bps / 100n}${
    bps % 100n
      ? `.${String(bps % 100n)
          .padStart(2, "0")
          .replace(/0$/, "")}`
      : ""
  }`;
}

/** Infer only a percentage that reproduces the saved integer amount exactly. */
export function inferDiscountBps(
  baseMinor: string,
  quantity: string,
  finalMinor: string,
): string | null {
  if (!/^\d+$/.test(finalMinor)) return null;
  const gross = serviceAmount(baseMinor, quantity),
    final = BigInt(finalMinor);
  if (final > gross) return null;
  if (gross === 0n) return "0";
  const candidate = ((gross - final) * 10000n + gross / 2n) / gross;
  const bps = candidate.toString();
  return serviceAmount(baseMinor, quantity, bps) === final ? bps : null;
}

export function visitPaymentPriceLine(item: RecordData): VisitPaymentPriceLine {
  const serviceId = String(item.service_id ?? "");
  const quantity = String(item.quantity ?? "1");
  const baseMinor = String(item.base_unit_price_minor ?? "");
  const finalMinor = /^\d+$/.test(String(item.final_amount_minor ?? ""))
    ? String(item.final_amount_minor)
    : null;
  const storedBps =
    item.discount_bps == null ? null : String(item.discount_bps);
  let bps = storedBps;
  if (bps === null && finalMinor !== null && /^\d+$/.test(baseMinor))
    bps = inferDiscountBps(baseMinor, quantity, finalMinor);
  const discountPercent = bps === null ? "" : bpsToPercent(bps);
  return {
    serviceId,
    quantity,
    price: minorToDecimal(baseMinor),
    discountPercent,
    manual: false,
    original: {
      serviceId,
      quantity,
      baseMinor,
      discountPercent,
      discountBps: storedBps,
      finalMinor,
    },
  };
}

function quantityUnits(value: string): bigint {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value))
    throw new Error("Проверьте количество");
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  if (units <= 0n) throw new Error("Проверьте количество");
  return units;
}

function sameMoney(line: VisitPaymentPriceLine): boolean {
  const original = line.original;
  return Boolean(
    original &&
    line.serviceId === original.serviceId &&
    decimalToMinor(line.price) === original.baseMinor &&
    quantityUnits(line.quantity) === quantityUnits(original.quantity) &&
    (line.discountPercent.trim() === ""
      ? original.discountPercent === ""
      : original.discountPercent !== "" &&
        percentToBps(line.discountPercent) ===
          percentToBps(original.discountPercent)),
  );
}

export function visitPaymentLineAmount(line: VisitPaymentPriceLine): bigint {
  // A fixed imported amount may not be expressible in whole basis points.
  const original = line.original;
  if (
    sameMoney(line) &&
    original?.finalMinor != null &&
    original.discountBps === null
  )
    return BigInt(original.finalMinor);
  return serviceAmount(
    decimalToMinor(line.price),
    line.quantity,
    line.discountPercent.trim() ? percentToBps(line.discountPercent) : "0",
  );
}

export function visitPaymentMoneyFields(line: VisitPaymentPriceLine): {
  quantity: string;
  discountBps?: string;
  unitPriceMinor?: string;
} {
  visitPaymentLineAmount(line);
  const unchanged = sameMoney(line);
  const preserveImported = unchanged && line.original?.discountBps === null;
  const baseMinor = decimalToMinor(line.price);
  return {
    quantity: line.quantity,
    ...(!preserveImported
      ? {
          discountBps: line.discountPercent.trim()
            ? percentToBps(line.discountPercent)
            : "0",
        }
      : {}),
    ...(line.manual && (!unchanged || !line.original)
      ? { unitPriceMinor: baseMinor }
      : {}),
  };
}
