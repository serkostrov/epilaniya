import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import { matchesEditItemReadback, matchesEditItems } from "./edit-items-model";
import {
  draftServiceTotal,
  sumVisitAmounts,
  visitDraftLineAmount,
} from "./visit-composition-price";

const scope = {
  module: "visit_items",
  network_id: "1",
  visit_id: "20",
  revision: 1,
};
const service: RecordData = {
  ...scope,
  recordID: "31",
  line_number: "1",
  service_id: "80",
  quantity: "1",
  duration_minutes: "30",
  base_unit_price_minor: "50000",
  final_amount_minor: "50000",
};
const goods: RecordData = {
  ...scope,
  recordID: "32",
  line_number: "51",
  retail_item_id: "91",
  quantity: "2",
  base_unit_price_minor: "3333",
  final_amount_minor: "6666",
};
const request = {
  networkId: "1",
  visitId: "20",
  items: [{ serviceId: "80", quantity: "1" }],
};

test("a service edit accepts its mixed receipt and confirms the unchanged goods after saving", () => {
  const receipt = [goods, service];
  assert.equal(matchesEditItems(receipt, request), true);
  assert.equal(
    matchesEditItemReadback([service, goods], receipt, request),
    true,
  );
  assert.equal(matchesEditItemReadback([service], receipt, request), false);
  assert.equal(
    matchesEditItemReadback(
      [service, { ...goods, quantity: "3" }],
      receipt,
      request,
    ),
    false,
  );
  assert.equal(
    matchesEditItems([service, { ...goods, visit_id: "99" }], request),
    false,
  );
});

test("visit total adds goods without treating them as service minutes or rounding them twice", () => {
  const serviceTotal = draftServiceTotal(
    [{ serviceId: "80", quantity: "1", visitItemId: "31" }],
    [service, goods],
  );
  assert.equal(
    sumVisitAmounts([serviceTotal, visitDraftLineAmount(3333, "2.5", "1000")]),
    "57500",
  );
  assert.equal(sumVisitAmounts([serviceTotal, undefined]), undefined);
});
