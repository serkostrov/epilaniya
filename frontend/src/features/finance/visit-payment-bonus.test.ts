import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import { validStoredRequest } from "@/features/commands/schema-model";
import {
  paymentOperationKey,
  paymentPlanKey,
  readPaymentPlan,
} from "./visit-payment-plan";
import {
  quickVisitPaymentPlan,
  verifyQuickVisitOutcome,
} from "./visit-payment-quick-model";
import {
  validateVisitPaymentContext,
  type VisitPaymentContext,
} from "./visit-payment-context";

const { WORKFLOW_INPUT_SCHEMAS } = await import(
  new URL("../../../../modules/domain/contracts.mjs", import.meta.url).href
);
const visit: RecordData = {
  recordID: "10",
  network_id: "1",
  module: "visits",
  revision: 4,
  client_id: "2",
  branch_id: "3",
  employee_id: "4",
};
const service: RecordData = {
  recordID: "11",
  network_id: "1",
  module: "visit_items",
  revision: 2,
  visit_id: "10",
  service_id: "5",
  quantity: "1.0000",
  base_unit_price_minor: "100000",
  final_amount_minor: "100000",
};
const context: VisitPaymentContext = {
  actorId: "6",
  visitId: "10",
  networkId: "1",
  branchId: "3",
  clientId: "2",
  visitRevision: 4,
  totalMinor: "100000",
  outstandingMinor: "0",
  eligibleCreditMinor: "80000",
  hasSale: false,
  eligibleSellers: [
    {
      recordID: "4",
      revision: 1,
      module: "employees",
      network_id: "1",
      status: "active",
    },
  ],
  quickAccounts: { cash: null, card: null },
  category: null,
  payments: [],
  procedureCoverage: null,
  bonusCards: [
    {
      cardId: "7",
      name: "Карта",
      number: null,
      balanceMinor: "90000",
      maximumMinor: "40000",
    },
  ],
};
const posted = { ...context, hasSale: true, outstandingMinor: "30000" };
const actions = ["WF-08", "WF-09"];

test("bonus-only plans allow an explicit partial amount and do not send cash or require full settlement", () => {
  const newPlan = quickVisitPaymentPlan(
    visit,
    [service],
    context,
    "6",
    { bonusCardId: "7", bonusAmount: "350" },
    actions,
  );
  assert.equal(newPlan.code, "WF-08");
  assert.deepEqual(newPlan.request.bonus, {
    cardId: "7",
    amountMinor: "35000",
  });
  assert.equal(newPlan.request.payment, undefined);
  assert.equal(newPlan.request.requireFullSettlement, undefined);
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-08"], newPlan.request),
    true,
  );
  const oldPlan = quickVisitPaymentPlan(
    visit,
    [{ ...service, sale_item_id: "12" }],
    posted,
    "6",
    { bonusCardId: "7", bonusAmount: "175,55" },
    actions,
  );
  assert.equal(oldPlan.code, "WF-09");
  assert.deepEqual(oldPlan.request, {
    networkId: "1",
    visitId: "10",
    clientId: "2",
    branchId: "3",
    expectedRevision: 4,
    mode: "bonus",
    bonus: { cardId: "7", amountMinor: "17555" },
  });
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-09"], oldPlan.request),
    true,
  );
  for (const choice of [
    { bonusCardId: "7", bonusAmount: "301" },
    { bonusCardId: "8", bonusAmount: "1" },
  ])
    assert.throws(() =>
      quickVisitPaymentPlan(visit, [service], posted, "6", choice, actions),
    );
  const key = paymentPlanKey(oldPlan.context);
  const storage = {
    getItem: (item: string) => (item === key ? JSON.stringify(oldPlan) : null),
  };
  assert.deepEqual(readPaymentPlan(storage, oldPlan.context), oldPlan);
  assert.equal(
    paymentOperationKey(readPaymentPlan(storage, oldPlan.context)!),
    paymentOperationKey(oldPlan),
  );
  assert.throws(() =>
    readPaymentPlan(storage, { ...oldPlan.context, branchId: "8" }),
  );
  assert.throws(() =>
    readPaymentPlan(storage, { ...oldPlan.context, clientId: "8" }),
  );
});

test("bonus outcome must match an independently read visit payment, including a later restoration", async () => {
  const plan = quickVisitPaymentPlan(
    visit,
    [{ ...service, sale_item_id: "12" }],
    posted,
    "6",
    { bonusCardId: "7", bonusAmount: "100" },
    actions,
  );
  const bonus = {
    cardId: "7",
    amountMinor: "10000",
    visitId: "10",
    clientId: "2",
    branchId: "3",
    operationId: "19",
    entryId: "20",
  };
  const outcome = {
    ok: true,
    workflow: "WF-09",
    operationId: "19",
    result: { bonus },
  };
  const fresh = { ...visit, revision: 5 };
  const after = {
    ...posted,
    visitRevision: 5,
    bonusPayments: [{ ...bonus, restoredMinor: "5000" }],
  };
  const read = async (path: string) => {
    assert.equal(path, "/v1/records/visits/10?networkId=1");
    return fresh;
  };
  assert.equal(
    await verifyQuickVisitOutcome(
      plan,
      visit,
      outcome,
      read,
      async () => after,
    ),
    fresh,
  );
  await assert.rejects(
    verifyQuickVisitOutcome(plan, visit, outcome, read, async () => ({
      ...after,
      bonusPayments: [],
    })),
  );
  await assert.rejects(
    verifyQuickVisitOutcome(
      plan,
      visit,
      { ...outcome, result: { bonus: { ...bonus, branchId: "8" } } },
      read,
      async () => after,
    ),
  );
  assert.equal(validateVisitPaymentContext(after, fresh, "1", "6"), after);
  assert.throws(() =>
    validateVisitPaymentContext(
      { ...after, bonusPayments: [{ ...bonus, restoredMinor: "10001" }] },
      fresh,
      "1",
      "6",
    ),
  );
});
