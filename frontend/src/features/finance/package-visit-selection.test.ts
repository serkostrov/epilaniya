import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "../../lib/types";
import type { PackageUnit } from "../commands/booking-client-unit-options";
import {
  advancePaymentPlan,
  paymentOperationKey,
  paymentPlanKey,
  readPaymentPlan,
  settlePaymentPlan,
  type VisitPaymentPlan,
} from "./visit-payment-plan";
import {
  packageUnitsForService,
  packageVisitAutoSelections,
  packageVisitItemsRequest,
  type PackageVisitLine,
} from "./package-visit-selection";

function unit(
  unitId: string,
  serviceIds: string[],
  remainingQuantity = "5",
): PackageUnit {
  return {
    unitId,
    productId: `product-${unitId}`,
    title: "Абонемент",
    detail: "Остаток",
    remainingQuantity,
    services: serviceIds.map((serviceId) => ({ serviceId, title: serviceId })),
  };
}
function line(
  key: string,
  serviceId: string,
  quantity = "1",
): PackageVisitLine {
  return { key, visitItemId: key, serviceId, quantity };
}

test("all visit services get their own unique eligible package", () => {
  const units = [unit("10", ["100"]), unit("11", ["101"]), unit("12", ["102"])];
  const selected = packageVisitAutoSelections(
    [line("1", "100"), line("2", "101")],
    units,
  );
  assert.deepEqual(
    [...selected].map(([key, value]) => [key, value.unitId]),
    [
      ["1", "10"],
      ["2", "11"],
    ],
  );
  assert.deepEqual(
    packageUnitsForService(units, "100").map((value) => value.unitId),
    ["10"],
  );
  assert.deepEqual(packageUnitsForService(units, "999"), []);
});

test("ambiguous and unavailable services require a deliberate choice", () => {
  const lines = [line("1", "100"), line("2", "101")];
  assert.equal(
    packageVisitAutoSelections(lines, [
      unit("10", ["100"]),
      unit("11", ["100"]),
    ]).size,
    0,
  );
});

test("insufficient units do not count as eligible automatic choices", () => {
  const selected = packageVisitAutoSelections(
    [line("1", "100", "1.25")],
    [unit("10", ["100"], "1"), unit("11", ["100"], "1.2500")],
  );
  assert.equal(selected.get("1")?.unitId, "11");
  assert.equal(
    packageVisitAutoSelections([line("1", "100", "0")], [unit("10", ["100"])])
      .size,
    0,
  );
});

test("unique choices sharing one pool are resolved together without overdraw", () => {
  const units = [unit("10", ["100", "101"], "2.5")];
  assert.equal(
    packageVisitAutoSelections(
      [line("1", "100", "1.25"), line("2", "101", "1.25")],
      units,
    ).size,
    2,
  );
  assert.equal(
    packageVisitAutoSelections(
      [line("1", "100", "1.25"), line("2", "101", "1.2501")],
      units,
    ).size,
    0,
  );
});

test("a deliberate selection remains selected and consumes capacity for auto choices", () => {
  const chosen = { ...line("1", "100", "2"), clientProductUnitId: "10" };
  const units = [
    unit("10", ["100", "101"], "2.5"),
    unit("11", ["100"]),
    unit("12", ["102"]),
  ];
  const selected = packageVisitAutoSelections(
    [chosen, line("2", "101"), line("3", "102")],
    units,
  );
  assert.deepEqual([...selected.keys()], ["3"]);
  assert.equal(chosen.clientProductUnitId, "10");
});

const items: RecordData[] = [
  {
    recordID: "1",
    module: "visit_items",
    revision: 1,
    service_id: "100",
    quantity: "1.0000",
    resource_id: "9",
    base_unit_price_minor: "5500",
    discount_bps: null,
    final_amount_minor: "4321",
  },
  {
    recordID: "2",
    module: "visit_items",
    revision: 1,
    service_id: "101",
    quantity: "2",
    base_unit_price_minor: "12000",
    discount_bps: "1000",
    final_amount_minor: "21600",
  },
];
const boundLines: PackageVisitLine[] = [
  {
    ...line("1", "100", "1.0000"),
    resourceId: "9",
    clientProductUnitId: "10",
    packageAvailableQuantity: "5",
  },
  {
    ...line("2", "101", "2"),
    clientProductUnitId: "11",
    packageAvailableQuantity: "5",
  },
];

test("one request contains all original lines in original order and omits saved monetary fields", () => {
  assert.deepEqual(packageVisitItemsRequest(items, [...boundLines].reverse()), [
    {
      serviceId: "100",
      quantity: "1.0000",
      resourceId: "9",
      visitItemId: "1",
      clientProductUnitId: "10",
    },
    {
      serviceId: "101",
      quantity: "2",
      visitItemId: "2",
      clientProductUnitId: "11",
    },
  ]);
  assert.equal(items[0].final_amount_minor, "4321");
  assert.equal(items[0].discount_bps, null);
});

test("missing, duplicate, extra and modified appointment lines cannot be submitted", () => {
  assert.throws(
    () => packageVisitItemsRequest(items, boundLines.slice(1)),
    /Набор услуг/,
  );
  assert.throws(
    () => packageVisitItemsRequest(items, [boundLines[0], boundLines[0]]),
    /Набор услуг/,
  );
  assert.throws(
    () => packageVisitItemsRequest(items, [...boundLines, boundLines[0]]),
    /Набор услуг/,
  );
  for (const patch of [
    { serviceId: "999" },
    { quantity: "3" },
    { resourceId: "8" },
    { visitItemId: "999" },
  ])
    assert.throws(
      () =>
        packageVisitItemsRequest(items, [
          { ...boundLines[0], ...patch },
          boundLines[1],
        ]),
      /Услуги записи/,
    );
});

test("all-line submission rechecks every verified pool and rejects aggregate overdraw", () => {
  assert.throws(
    () =>
      packageVisitItemsRequest(items, [
        boundLines[0],
        { ...boundLines[1], packageAvailableQuantity: undefined },
      ]),
    /дождитесь проверки/,
  );
  assert.throws(
    () =>
      packageVisitItemsRequest(
        items,
        boundLines.map((value) => ({
          ...value,
          clientProductUnitId: "10",
          packageAvailableQuantity: "2",
        })),
      ),
    /Недостаточно процедур/,
  );
});

test("the whole package visit advances with the fresh revision and retries the exact saved intent", () => {
  const context = { userId: "9", networkId: "1", branchId: "2", visitId: "4" };
  const prepared: VisitPaymentPlan = {
    version: 1,
    context,
    id: "all-package-lines-operation",
    code: "WF-05",
    state: "unknown",
    request: {
      networkId: "1",
      visitId: "4",
      mode: "edit_items",
      expectedRevision: 7,
      items: packageVisitItemsRequest(items, boundLines),
    },
    next: {
      code: "WF-06",
      request: {
        networkId: "1",
        visitId: "4",
        mode: "consume_products",
        expectedRevision: 7,
      },
    },
  };
  const next = advancePaymentPlan(prepared, {
    ok: true,
    result: {
      visit: { recordID: "4", branch_id: "2", revision: 8 },
      items: items.map((item) => ({
        ...item,
        recordID: `fresh-${item.recordID}`,
        visit_id: "4",
      })),
    },
  })!;
  assert.deepEqual(next.request, {
    networkId: "1",
    visitId: "4",
    mode: "consume_products",
    expectedRevision: 8,
  });
  assert.equal(next.id, prepared.id);
  assert.equal(paymentOperationKey(next), "all-package-lines-operation:WF-06");
  const saved = new Map([[paymentPlanKey(context), JSON.stringify(next)]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value);
    },
    removeItem: (key: string) => {
      saved.delete(key);
    },
  };
  assert.deepEqual(
    readPaymentPlan(storage, context),
    JSON.parse(JSON.stringify(next)),
  );
  assert.equal(settlePaymentPlan(storage, next, null, false), false);
  assert.deepEqual(
    readPaymentPlan(storage, context),
    JSON.parse(JSON.stringify(next)),
  );
  assert.deepEqual(
    prepared.request.items,
    packageVisitItemsRequest(items, boundLines),
  );
});
