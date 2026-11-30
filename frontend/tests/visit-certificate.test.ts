import test from "node:test";
import assert from "node:assert/strict";
import {
  boundedRecords,
  completeSafeOperation,
  readOperation,
  saveOperation,
  spendRequest,
  validateFunding,
  retrySafeOperation,
  operationStorageKey,
  type VisitScope,
  type SafeOperation,
  type Funding,
} from "../src/features/visits/certificate-model";
import { validStoredRequest } from "../src/features/commands/schema-model";
import { allowedRoute } from "../src/server/transport";
import type { RecordData } from "../src/lib/types";
import { restorableCommandIntent } from "../src/features/commands/booking-intent";
import {
  commandFieldVisible,
  initialRequest,
} from "../src/features/commands/catalog";
const { WORKFLOW_INPUT_SCHEMAS } = await import(
  new URL("../../modules/domain/contracts.mjs", import.meta.url).href
);
const scope: VisitScope = {
  actorId: "1",
  networkId: "2",
  branchId: "3",
  clientId: "4",
  visitId: "5",
  visitRevision: 7,
};
const sale: RecordData = {
  module: "sales",
  recordID: "6",
  revision: 8,
  network_id: "2",
  client_id: "4",
  branch_id: "3",
  visit_id: "5",
  state: "posted",
};
const dues: RecordData[] = [
  {
    module: "receivables",
    recordID: "11",
    network_id: "2",
    client_id: "4",
    origin_branch_id: "3",
    sale_item_id: "10",
    revision: 9,
    outstanding_minor: "10000",
    allocated_minor: "0",
    certificate_covered_minor: "0",
  },
];
const choice = {
  productId: "12",
  unitId: "13",
  productRevision: 2,
  unitRevision: 3,
  remainingMinor: "20000",
  label: "TEST",
  mode: "bearer",
};
const built = () => spendRequest(scope, "6", choice, dues, { "11": "6000" });
function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => {
      values.set(k, v);
    },
  };
}
test("partial coverage uses exact receivable and visit revisions and matches actual WF09 schema", () => {
  const { request, leg } = built();
  assert.equal(request.certificateTarget.amountMinor, "6000");
  assert.equal(request.certificateTarget.allocations[0].expectedRevision, 9);
  assert.equal(request.certificateTarget.expectedVisitRevision, 7);
  assert.equal(leg.kind, "spend");
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-09"], {
      ...request,
      certificateIntentId: "a".repeat(32),
    }),
    true,
  );
  assert.equal("cashAccountId" in request, false);
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-09"], {
      ...request,
      certificateIntentId: "a".repeat(32),
      amountMinor: "6000",
    }),
    false,
  );
});

test("bonus refund reconciles the original allocations and settles only after native readback", async () => {
  const f: Funding = {
    saleId: "6",
    clientId: "4",
    branchId: "3",
    saleRevision: 8,
    dueRevisions: [{ receivableId: "11", revision: 9 }],
    choices: [
      {
        kind: "bonus",
        allocationId: "15",
        receivableId: "11",
        saleItemId: "10",
        availableMinor: "5000",
        label: "Бонусы",
      },
    ],
  };
  const paid = [{ ...dues[0], bonus_covered_minor: "5000" }];
  assert.deepEqual(validateFunding(f, scope, sale, paid), f);
  assert.throws(() =>
    validateFunding({ ...f, choices: [] }, scope, sale, paid),
  );
  const operation: SafeOperation = {
    scope,
    command: "WF-11",
    key: "bonus-refund-test",
    phase: "execution",
    request: {
      networkId: "2",
      saleId: "6",
      branchId: "3",
      reason: "Возврат",
      items: [
        {
          saleItemId: "10",
          quantity: "1",
          refundLegs: [
            { kind: "bonus", allocationId: "15", amountMinor: "5000" },
          ],
        },
      ],
    },
  };
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-11"], operation.request),
    true,
  );
  const local = storage();
  const store = {
    ...local,
    removeItem: (key: string) => local.values.delete(key),
  };
  saveOperation(store, operation);
  const refund = {
    module: "refunds",
    recordID: "17",
    revision: 1,
    network_id: "2",
    sale_id: "6",
    client_id: "4",
    branch_id: "3",
    state: "posted",
    operation_id: "18",
    bonus_restored_minor: "5000",
  };
  const outcome = {
    ok: true,
    workflow: "WF-11",
    operationId: "18",
    result: { refund },
  };
  await assert.rejects(
    completeSafeOperation(operation, outcome, {
      storage: store,
      isCurrent: () => true,
      read: async <T>() => ({ ...refund, bonus_restored_minor: "4000" }) as T,
    }),
  );
  assert.deepEqual(readOperation(store, scope), operation);
  assert.equal(
    await completeSafeOperation(operation, outcome, {
      storage: store,
      isCurrent: () => true,
      read: async <T>(path: string) => {
        assert.equal(path, "/v1/records/refunds/17?networkId=2");
        return refund as T;
      },
    }),
    true,
  );
  assert.equal(readOperation(store, scope), null);
});
test("excess coverage, wrong client/branch and missing revisions fail closed", () => {
  assert.throws(() =>
    spendRequest(scope, "6", choice, dues, { "11": "10001" }),
  );
  assert.throws(() =>
    spendRequest(scope, "6", { ...choice, remainingMinor: "5000" }, dues, {
      "11": "6000",
    }),
  );
  for (const changes of [
    { client_id: "999" },
    { origin_branch_id: "999" },
    { revision: NaN },
  ])
    assert.throws(() =>
      spendRequest(scope, "6", choice, [{ ...dues[0], ...changes }], {
        "11": "6000",
      }),
    );
});
test("safe journal restores immutable original scope and refuses another actor/network/branch/client/visit", () => {
  const store = storage(),
    op: SafeOperation = {
      scope,
      command: "WF-09",
      key: "operation-0001",
      request: built().request,
      phase: "preparation",
    };
  saveOperation(store, op);
  assert.deepEqual(readOperation(store, scope), op);
  assert.deepEqual(readOperation(store, { ...scope, visitRevision: 8 }), op);
  for (const key of [
    "actorId",
    "networkId",
    "branchId",
    "clientId",
    "visitId",
  ] as const)
    assert.equal(readOperation(store, { ...scope, [key]: "999" }), null);
  assert.throws(() =>
    saveOperation(store, {
      ...op,
      request: { ...op.request, certificateCode: "TEST-private" },
    }),
  );
  assert.equal(
    [...store.values.values()].some((v) => v.includes("TEST-private")),
    false,
  );
  store.setItem(
    operationStorageKey(scope),
    JSON.stringify({ ...op, request: { ...op.request, visitId: "999" } }),
  );
  assert.throws(() => readOperation(store, scope));
});
test("lost prepare reply recovers original key/body and native replay uses exact handle", async () => {
  const op: SafeOperation = {
    scope,
    command: "WF-09",
    key: "operation-0001",
    request: built().request,
    phase: "preparation",
  };
  const events: string[] = [];
  let saved: SafeOperation | undefined;
  const result = await retrySafeOperation(op, {
    isCurrent: () => true,
    save: (o) => {
      saved = o;
      events.push("save");
    },
    recover: async (o) => {
      assert.deepEqual(o, op);
      events.push("recover");
      return { certificateIntentId: "x".repeat(32) };
    },
    execute: async (o) => {
      assert.equal(o.key, op.key);
      assert.deepEqual(o.request, {
        ...op.request,
        certificateIntentId: "x".repeat(32),
      });
      events.push("execute");
      return { ok: true };
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, ["recover", "save", "execute"]);
  await retrySafeOperation(saved!, {
    isCurrent: () => true,
    save: () => assert.fail(),
    recover: async () => {
      assert.fail();
    },
    execute: async (o) => assert.deepEqual(o, saved),
  });
});
test("late recovery after context replacement is journaled without executing or applying result", async () => {
  let release!: (v: { certificateIntentId: string }) => void,
    active = true,
    saved = false;
  const op: SafeOperation = {
    scope,
    command: "WF-09",
    key: "operation-0001",
    request: built().request,
    phase: "preparation",
  };
  const promise = retrySafeOperation(op, {
    isCurrent: () => active,
    save: () => {
      saved = true;
    },
    recover: () =>
      new Promise((r) => {
        release = r;
      }),
    execute: async () => assert.fail("late native write"),
  });
  active = false;
  release({ certificateIntentId: "z".repeat(32) });
  assert.equal(await promise, null);
  assert.equal(saved, true);
});
test("recovery unavailable retains unknown operation and does not start a new prepare", async () => {
  const op: SafeOperation = {
    scope,
    command: "WF-09",
    key: "operation-0001",
    request: built().request,
    phase: "preparation",
  };
  await assert.rejects(
    retrySafeOperation(op, {
      isCurrent: () => true,
      save: () => assert.fail(),
      recover: async () => {
        throw new Error("unavailable");
      },
      execute: async () => assert.fail(),
    }),
  );
  assert.equal(op.phase, "preparation");
});
test("refund funding reconciles both original sources and rejects revision drift/duplicate allocation", () => {
  const paid = [
    {
      ...dues[0],
      outstanding_minor: "0",
      allocated_minor: "4000",
      certificate_covered_minor: "6000",
    },
  ];
  const f: Funding = {
    saleId: "6",
    clientId: "4",
    branchId: "3",
    saleRevision: 8,
    dueRevisions: [{ receivableId: "11", revision: 9 }],
    choices: [
      {
        kind: "cash",
        allocationId: "14",
        receivableId: "11",
        saleItemId: "10",
        availableMinor: "4000",
        label: "TEST cash",
      },
      {
        kind: "certificate",
        allocationId: "15",
        receivableId: "11",
        saleItemId: "10",
        availableMinor: "6000",
        label: "TEST certificate",
      },
    ],
  };
  assert.deepEqual(validateFunding(f, scope, sale, paid), f);
  assert.throws(() =>
    validateFunding({ ...f, saleRevision: 9 }, scope, sale, paid),
  );
  assert.throws(() =>
    validateFunding(
      { ...f, dueRevisions: [{ receivableId: "11", revision: 10 }] },
      scope,
      sale,
      paid,
    ),
  );
  assert.throws(() =>
    validateFunding(
      { ...f, choices: [...f.choices, f.choices[0]] },
      scope,
      sale,
      paid,
    ),
  );
  const request = {
    networkId: "2",
    saleId: "6",
    branchId: "3",
    reason: "TEST refund",
    cashAccountId: "20",
    categoryId: "21",
    items: [
      {
        saleItemId: "10",
        quantity: "1",
        refundLegs: f.choices.map((c) => ({
          kind: c.kind,
          allocationId: c.allocationId,
          amountMinor: c.availableMinor,
        })),
      },
    ],
  };
  assert.equal(
    validStoredRequest(WORKFLOW_INPUT_SCHEMAS["WF-11"], request),
    true,
  );
});
test("bounded module read requires complete scoped result and refuses truncation or foreign rows", async () => {
  const good = { records: dues, total: 1, offset: 0, limit: 101 };
  await assert.rejects(
    boundedRecords(
      "receivables",
      "2",
      { client_id: "4" },
      100,
      async () => ({ ...good, total: 101 }) as never,
    ),
  );
  await assert.rejects(
    boundedRecords(
      "receivables",
      "2",
      { client_id: "4" },
      100,
      async () =>
        ({ ...good, records: [{ ...dues[0], network_id: "999" }] }) as never,
    ),
  );
  assert.deepEqual(
    await boundedRecords(
      "receivables",
      "2",
      { client_id: "4" },
      100,
      async () => good as never,
    ),
    dues,
  );
});
test("BFF exposes only authenticated private preparation endpoints and read-only funding", () => {
  for (const route of ["resolve", "prepare", "recover-preparation"])
    assert.equal(allowedRoute(["v1", "certificates", route], "POST"), true);
  assert.equal(
    allowedRoute(["v1", "certificates", "refund-funding"], "GET"),
    true,
  );
  assert.equal(
    allowedRoute(["v1", "certificates", "refund-funding"], "POST"),
    false,
  );
  assert.equal(allowedRoute(["v1", "certificates", "fulfill"], "POST"), false);
});
test("late native response does not deliver a result after actor or visit replacement", async () => {
  let resolve!: (v: unknown) => void,
    active = true;
  const op: SafeOperation = {
    scope,
    command: "WF-09",
    key: "operation-0001",
    request: { ...built().request, certificateIntentId: "a".repeat(32) },
    phase: "execution",
  };
  const promise = retrySafeOperation(op, {
    isCurrent: () => active,
    recover: async () => assert.fail(),
    save: () => assert.fail(),
    execute: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  active = false;
  resolve({ ok: true });
  assert.equal(await promise, null);
});
test("generic visit sale and cash payment preserve exact entity on unknown replay", () => {
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-08"],
    request = {
      networkId: "2",
      branchId: "3",
      clientId: "4",
      visitId: "5",
      sellerId: "8",
      items: [
        {
          kind: "service",
          serviceId: "9",
          visitItemId: "10",
          quantity: "1",
          discountBps: "500",
        },
      ],
    };
  const intent = {
    version: 1 as const,
    userId: "1",
    networkId: "2",
    code: "WF-08",
    key: "operation-0001",
    request,
    state: "unknown" as const,
    createdAt: new Date().toISOString(),
  };
  const context = {
    userId: "1",
    networkId: "2",
    code: "WF-08",
    branchId: "3",
    allowedBranchIds: ["3"],
    actions: ["WF-08"],
    initial: { clientId: "4", branchId: "3", visitId: "5" },
  };
  assert.equal(restorableCommandIntent(schema, intent, context), true);
  assert.equal(
    restorableCommandIntent(schema, intent, {
      ...context,
      initial: { ...context.initial, visitId: "999" },
    }),
    false,
  );
  assert.equal(
    restorableCommandIntent(schema, intent, {
      ...context,
      initial: { ...context.initial, branchId: "999" },
    }),
    false,
  );
  assert.equal(
    initialRequest("WF-09", "2", "3", { clientId: "4", visitId: "5" }).mode,
    "cash",
  );
  for (const field of ["certificateIntentId", "certificateTarget", "mode"])
    assert.equal(commandFieldVisible("WF-09", "", field), false);
});
