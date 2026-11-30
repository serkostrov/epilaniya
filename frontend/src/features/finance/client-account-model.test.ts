import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@/lib/api";
import {
  persistIntent,
  prepareIntent,
  settleIntent,
  intentStorageKey,
} from "@/features/commands/intent";
import {
  clientAccountIntentScope,
  clientAccountScope,
  existingCreditRequest,
  topUpRequest,
  validateClientFinanceContext,
  loadClientFinanceContext,
  readClientAccountIntent,
  strictAccountAmount,
  verifyTopUpMovement,
  verifyAccountCredit,
  type ClientFinanceContext,
} from "./client-account-model";
import type { RecordData } from "@/lib/types";

const context = {
  userId: "9",
  actorId: "9",
  networkId: "1",
  clientId: "2",
  branchId: "3",
};
const sale: RecordData = {
  module: "sales",
  recordID: "4",
  revision: 7,
  network_id: "1",
  client_id: "2",
  branch_id: "3",
  state: "posted",
};
const due: RecordData = {
  module: "receivables",
  recordID: "5",
  revision: 1,
  network_id: "1",
  client_id: "2",
  origin_branch_id: "3",
  sale_item_id: "6",
  sale_id: "4",
  outstanding_minor: "10001",
};
const data: ClientFinanceContext = {
  actorId: "9",
  networkId: "1",
  clientId: "2",
  branchId: "3",
  eligibleCreditMinor: "8001",
  outstandingMinor: "10001",
  sales: [sale],
  receivables: [due],
};
function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

test("partial credit is exact and never creates another receipt", () => {
  const request = existingCreditRequest(context, data, "4", "80,01");
  assert.deepEqual(request, {
    mode: "existing_credit",
    networkId: "1",
    clientId: "2",
    branchId: "3",
    saleId: "4",
    amountMinor: "8001",
    expectedSaleRevision: 7,
  });
  assert.equal(Object.hasOwn(request, "cashAccountId"), false);
  assert.throws(() => existingCreditRequest(context, data, "4", "80.02"));
  assert.throws(() =>
    existingCreditRequest(
      context,
      { ...data, eligibleCreditMinor: "20000" },
      "4",
      "100.02",
    ),
  );
});
test("money parsing rejects coercion, hidden spaces, negative, zero and rounded fractions", () => {
  assert.equal(strictAccountAmount("123456789.01"), "12345678901");
  for (const value of [
    "0",
    "-1",
    "1.001",
    "1e2",
    "1 2",
    "1.2.3",
    "Infinity",
    "",
    "+2",
    "99999999999999999",
  ])
    assert.throws(() => strictAccountAmount(value), value);
  const request = topUpRequest(context, "10", "11", "1,01");
  assert.equal(request.amountMinor, "101");
  assert.deepEqual(request.allocations, []);
  assert.equal(Object.hasOwn(request, "visitId"), false);
  assert.equal(Object.hasOwn(request, "saleId"), false);
});
test("finance snapshots reject actor/network/client/branch shifts and incomplete debt sets", async () => {
  for (const field of ["actorId", "networkId", "clientId", "branchId"] as const)
    assert.throws(() =>
      validateClientFinanceContext({ ...data, [field]: "99" }, context),
    );
  for (const row of [
    { ...sale, client_id: "99" },
    { ...sale, branch_id: "99" },
    { ...sale, state: "cancelled" },
  ])
    assert.throws(() =>
      validateClientFinanceContext({ ...data, sales: [row] }, context),
    );
  for (const row of [
    { ...due, client_id: "99" },
    { ...due, origin_branch_id: "99" },
    { ...due, sale_id: "99" },
    { ...due, outstanding_minor: 10001 },
    { ...due, outstanding_minor: "-1" },
  ])
    assert.throws(() =>
      validateClientFinanceContext({ ...data, receivables: [row] }, context),
    );
  assert.throws(() =>
    validateClientFinanceContext(
      { ...data, outstandingMinor: "10002" },
      context,
    ),
  );
  assert.throws(() =>
    validateClientFinanceContext({ ...data, receivables: [due, due] }, context),
  );
  let path = "";
  assert.deepEqual(
    await loadClientFinanceContext(context, async (value) => {
      path = value;
      return data;
    }),
    data,
  );
  assert.equal(path, "/v1/clients/2/finance-context?networkId=1&branchId=3");
});
test("unknown operation remains attached to its original actor/client/branch, body and key", () => {
  const memory = storage(),
    scope = clientAccountIntentScope(context),
    request = existingCreditRequest(context, data, "4", "20.00");
  const intent = prepareIntent(scope, request, null, "original-key");
  persistIntent(memory, intent);
  assert.deepEqual(readClientAccountIntent(memory, context)?.request, request);
  assert.throws(() =>
    prepareIntent(scope, { ...request, amountMinor: "3000" }, intent),
  );
  for (const field of [
    "userId",
    "actorId",
    "clientId",
    "networkId",
    "branchId",
  ] as const) {
    const changed = { ...context, [field]: "99" };
    assert.notEqual(clientAccountScope(context), clientAccountScope(changed));
    assert.equal(readClientAccountIntent(memory, changed), null);
  }
  assert.equal(settleIntent(memory, intent, "clear", false), false);
  assert.equal(readClientAccountIntent(memory, context)?.key, "original-key");
  memory.setItem(
    intentStorageKey(scope),
    JSON.stringify({ ...intent, request: { ...request, clientId: "99" } }),
  );
  assert.throws(() => readClientAccountIntent(memory, context));
});
test("top-up acceptance requires exact independent primary receipt readback", async () => {
  const request = topUpRequest(context, "10", "11", "1.01");
  const movement: RecordData = {
    module: "money_movements",
    recordID: "12",
    revision: 1,
    network_id: "1",
    client_id: "2",
    cash_branch_id: "3",
    cash_account_id: "10",
    category_id: "11",
    amount_minor: "101",
    kind: "receipt",
    state: "posted",
    operation_id: "13",
  };
  await verifyTopUpMovement(
    context,
    request,
    movement,
    "13",
    async () => movement,
  );
  for (const change of [
    { client_id: "99" },
    { cash_branch_id: "99" },
    { amount_minor: "102" },
    { visit_id: "14" },
    { sale_id: "4" },
    { operation_id: "99" },
    { state: "draft" },
  ])
    await assert.rejects(
      verifyTopUpMovement(context, request, movement, "13", async () => ({
        ...movement,
        ...change,
      })),
      ApiError,
    );
});
test("credit acceptance rejects duplicate/oversized allocations and another client's original sale chain", async () => {
  const request = existingCreditRequest(context, data, "4", "20");
  const allocation: RecordData = {
    module: "payment_allocations",
    recordID: "15",
    revision: 1,
    network_id: "1",
    money_movement_id: "12",
    receivable_id: "5",
    amount_minor: "2000",
    operation_id: "13",
  };
  const item: RecordData = {
    module: "sale_items",
    recordID: "6",
    revision: 1,
    network_id: "1",
    sale_id: "4",
  };
  const read = async (path: string) =>
    path.includes("payment_allocations")
      ? allocation
      : path.includes("receivables")
        ? due
        : item;
  await verifyAccountCredit(context, request, [allocation], "13", read);
  await assert.rejects(
    verifyAccountCredit(context, request, [allocation, allocation], "13", read),
  );
  await assert.rejects(
    verifyAccountCredit(
      context,
      request,
      [{ ...allocation, amount_minor: "2001" }],
      "13",
      read,
    ),
  );
  await assert.rejects(
    verifyAccountCredit(context, request, [allocation], "13", async (path) =>
      path.includes("receivables") ? { ...due, client_id: "99" } : read(path),
    ),
  );
  await assert.rejects(
    verifyAccountCredit(context, request, [allocation], "13", async (path) =>
      path.includes("sale_items") ? { ...item, sale_id: "99" } : read(path),
    ),
  );
});

// New context is exposed through the same authenticated, read-only transport.
import { allowedRoute } from "../../server/transport";
test("client account context proxy is read only and accepts only exact client IDs", () => {
 assert.equal(allowedRoute(["v1","clients","42","finance-context"],"GET"),true);
 for(const method of ["POST","PATCH","DELETE"])assert.equal(allowedRoute(["v1","clients","42","finance-context"],method),false);
 for(const value of ["0","-1","42/extra","1.2","x"])assert.equal(allowedRoute(["v1","clients",value,"finance-context"],"GET"),false);
});
