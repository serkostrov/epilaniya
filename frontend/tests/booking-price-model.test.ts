import { strict as assert } from "node:assert";
import { test } from "node:test";
import { bookingPriceMinor } from "../src/features/commands/booking-price-model";
import type { BookingService } from "../src/features/commands/booking-services-model";

const service = (priceMinor: string | null): BookingService => ({
  id: "1",
  name: "Услуга",
  category: "",
  priceMinor,
  durationMinutes: 30,
  requiresResource: false,
});
const calc = (
  items: Record<string, unknown>[],
  price = "100",
  discount?: unknown,
  clientDiscount?: unknown,
  ready = true,
) =>
  bookingPriceMinor(items, [service(price)], discount, clientDiscount, ready);

test("rounds gross and discounted amounts half up for each line", () => {
  assert.equal(
    calc([{ serviceId: "1", quantity: "0.5", discountBps: "50" }], "1"),
    "1",
  );
  assert.equal(calc([{ serviceId: "1", quantity: "0.4999" }], "1"), "0");
  assert.equal(
    calc(
      [
        { serviceId: "1", quantity: "1" },
        { serviceId: "1", quantity: "1" },
      ],
      "1",
      "50",
    ),
    "2",
  );
  assert.equal(
    calc([{ serviceId: "1", quantity: "1.2345" }], "10001"),
    "12346",
  );
});

test("uses item, global and client discounts in priority order, including explicit zero", () => {
  assert.equal(
    calc([{ serviceId: "1", discountBps: "0" }], "10000", "20", "3000"),
    "10000",
  );
  assert.equal(
    calc([{ serviceId: "1", discountBps: "" }], "10000", "12,5", "3000"),
    "8750",
  );
  assert.equal(calc([{ serviceId: "1" }], "10000", "", "3000"), "7000");
  assert.equal(
    calc([{ serviceId: "1", quantity: "" }], "100", undefined, null),
    "100",
  );
});

test("withholds incomplete or invalid inputs and retains service value for a product unit", () => {
  assert.equal(
    bookingPriceMinor([], [service("100")], undefined, undefined, true),
    undefined,
  );
  assert.equal(
    bookingPriceMinor(
      [{ serviceId: "1" }],
      [service(null)],
      undefined,
      undefined,
      true,
    ),
    undefined,
  );
  assert.equal(
    bookingPriceMinor(
      [{ serviceId: "1" }],
      undefined,
      undefined,
      undefined,
      true,
    ),
    undefined,
  );
  assert.equal(
    calc([{ serviceId: "1" }], "100", undefined, undefined, false),
    undefined,
  );
  assert.equal(calc([{ serviceId: "2" }]), undefined);
  assert.equal(calc([{ serviceId: "1", quantity: "0" }]), undefined);
  assert.equal(calc([{ serviceId: "1", quantity: "1.00001" }]), undefined);
  assert.equal(calc([{ serviceId: "1", discountBps: "100.01" }]), undefined);
  assert.equal(
    calc([{ serviceId: "1" }], "100", undefined, "10001"),
    undefined,
  );
  assert.equal(calc([{ serviceId: "1", clientProductUnitId: "5" }]), "100");
});
