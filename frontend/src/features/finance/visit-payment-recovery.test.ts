import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "../../lib/types";
import {
  paymentPlanKey,
  paymentOperationKey,
  recoveryVisitRecord,
  type VisitPaymentPlan,
} from "./visit-payment-plan";

const context = { userId: "10", networkId: "1", visitId: "70", branchId: "2" };
const original: RecordData = {
  module: "visits",
  recordID: "70",
  revision: 1,
  network_id: "1",
  client_id: "5",
  branch_id: "2",
  employee_id: "7",
  state_id: "60",
};
const plan: VisitPaymentPlan = {
  version: 1,
  context,
  id: "original-operation",
  code: "WF-06",
  state: "unknown",
  request: {
    networkId: "1",
    visitId: "70",
    mode: "consume_products",
    expectedRevision: 2,
  },
};
function storage(value: VisitPaymentPlan | null) {
  const values = new Map(
    value ? [[paymentPlanKey(context), JSON.stringify(value)]] : [],
  );
  return { values, getItem: (key: string) => values.get(key) ?? null };
}

test("unknown visit write recovers a newer read revision while retaining its original request and operation key", async () => {
  const retained = storage(plan),
    before = [...retained.values];
  const result = await recoveryVisitRecord(
    retained,
    context,
    original,
    async (path) => {
      assert.equal(path, "/v1/records/visits/70?networkId=1");
      return { ...original, revision: 3 };
    },
  );
  assert.equal(result.record.revision, 3);
  assert.deepEqual(result.plan, plan);
  assert.equal(result.plan!.request.expectedRevision, 2);
  assert.equal(paymentOperationKey(result.plan!), "original-operation:WF-06");
  assert.deepEqual([...retained.values], before);
});

test("ordinary opening without unknown intent preserves the supplied record and needs no recovery read", async () => {
  const result = await recoveryVisitRecord(
    storage(null),
    context,
    original,
    async () => {
      throw new Error("unexpected read");
    },
  );
  assert.equal(result.record, original);
  assert.equal(result.plan, null);
});

for (const [field, value] of Object.entries({
  recordID: "71",
  network_id: "3",
  client_id: "6",
  branch_id: "3",
  employee_id: "8",
  revision: 0,
}))
  test(`unknown recovery rejects a changed ${field} and retains the operation`, async () => {
    const retained = storage(plan),
      before = [...retained.values];
    await assert.rejects(
      recoveryVisitRecord(retained, context, original, async () => ({
        ...original,
        revision: 3,
        [field]: value,
      })),
      /прежнему контексту/,
    );
    assert.deepEqual([...retained.values], before);
  });

test("failed recovery read keeps the immutable operation for the next retry", async () => {
  const retained = storage(plan),
    before = [...retained.values];
  await assert.rejects(
    recoveryVisitRecord(retained, context, original, async () => {
      throw new Error("read unavailable");
    }),
    /read unavailable/,
  );
  assert.deepEqual([...retained.values], before);
});
