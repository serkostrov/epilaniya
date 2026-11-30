import test from "node:test";
import assert from "node:assert/strict";
import type { CursorRecordPage, RecordData, Schema } from "@/lib/types";
import {
  canReadClientSummaryModule,
  clientSummaryScope,
  loadSummaryClient,
  loadSummaryContacts,
  loadSummaryMetrics,
  scopedSummaryValue,
  summaryClientId,
  summaryContacts,
  summaryCount,
  summaryLoyaltyPoints,
  type ClientSummaryContext,
} from "./visit-client-summary-model";

const schema = {
  modules: ["clients", "client_contacts", "client_metrics"].map((handle) => ({
    handle,
    fields: [],
    label: handle,
    writeMode: "command",
  })),
  workflows: [],
  permissions: {
    actions: [],
    editableModules: [],
    readableModules: ["clients", "client_contacts", "client_metrics"],
  },
  actor: {
    id: "10",
    networkId: "1",
    branches: ["2", "3"],
    roles: [],
    superuser: false,
  },
} satisfies Schema;
const context: ClientSummaryContext = {
  userId: "10",
  networkId: "1",
  branchId: "2",
  clientId: "30",
  schema,
};
const visit: RecordData = {
  recordID: "40",
  module: "visits",
  revision: 1,
  network_id: "1",
  branch_id: "2",
  client_id: "30",
};
const client: RecordData = {
  recordID: "30",
  module: "clients",
  revision: 1,
  network_id: "1",
};
const contact = (
  id: string,
  values: Record<string, unknown> = {},
): RecordData => ({
  recordID: id,
  module: "client_contacts",
  revision: 1,
  network_id: "1",
  client_id: "30",
  kind: "phone",
  active: true,
  normalized_value: "+15555550101",
  raw_value: "+1 (555) 555-0101",
  is_primary: false,
  ...values,
});
const page = (
  records: RecordData[],
  hasMore = false,
  nextCursor: string | null = null,
): CursorRecordPage => ({ records, limit: 100, hasMore, nextCursor });

test("client block denies missing modules and permissions and foreign visit contexts", () => {
  assert.equal(canReadClientSummaryModule(schema, "clients"), true);
  assert.equal(
    canReadClientSummaryModule({ ...schema, modules: [] }, "clients"),
    false,
  );
  assert.equal(
    canReadClientSummaryModule(
      {
        ...schema,
        permissions: { ...schema.permissions, readableModules: undefined },
      },
      "clients",
    ),
    true,
  );
  assert.equal(
    canReadClientSummaryModule(
      {
        ...schema,
        permissions: { ...schema.permissions, readableModules: [] },
      },
      "clients",
    ),
    false,
  );
  assert.equal(summaryClientId(visit, context), "30");
  for (const patch of [
    { network_id: "9" },
    { branch_id: "3" },
    { module: "sales" },
    { client_id: "0" },
    { client_id: 30 },
  ])
    assert.equal(summaryClientId({ ...visit, ...patch }, context), "");
  assert.equal(
    summaryClientId(visit, {
      ...context,
      schema: { ...schema, actor: { ...schema.actor, branches: [] } },
    }),
    "",
  );
  assert.equal(summaryClientId(visit, { ...context, branchId: "" }), "30");
  const networkWideActor = {
    ...schema,
    actor: { ...schema.actor, branches: [] },
  };
  // The workspace branch list is authorized by server allBranches(actor), even
  // when the actor has no per-employee branch assignment.
  assert.equal(
    summaryClientId(visit, {
      ...context,
      schema: networkWideActor,
      allowedBranchIds: ["2", "3"],
    }),
    "30",
  );
  assert.equal(
    summaryClientId(visit, {
      ...context,
      schema: networkWideActor,
      allowedBranchIds: ["3"],
    }),
    "",
  );
  assert.equal(
    summaryClientId(visit, { ...context, allowedBranchIds: [] }),
    "",
  );
  assert.equal(
    summaryClientId(visit, {
      ...context,
      branchId: "3",
      allowedBranchIds: ["2", "3"],
    }),
    "",
  );
});

test("late responses cannot supply data to a changed user, network, branch, client or permission scope", () => {
  const scope = clientSummaryScope(context);
  const pending = { scope, value: client };
  assert.equal(scopedSummaryValue(pending, scope), client);
  for (const changed of [
    { ...context, userId: "11" },
    { ...context, networkId: "9" },
    { ...context, branchId: "3" },
    { ...context, clientId: "31" },
    {
      ...context,
      schema: {
        ...schema,
        permissions: { ...schema.permissions, readableModules: [] },
      },
    },
    {
      ...context,
      schema: { ...schema, actor: { ...schema.actor, branches: [] } },
    },
  ])
    assert.equal(
      scopedSummaryValue(pending, clientSummaryScope(changed)),
      undefined,
    );
});

test("client reads validate module, network and exact client ID", async () => {
  assert.equal(
    await loadSummaryClient("1", "30", async (path) => {
      assert.equal(path, "/v1/records/clients/30?networkId=1");
      return client;
    }),
    client,
  );
  for (const patch of [
    { network_id: "9" },
    { module: "visits" },
    { recordID: "31" },
  ])
    await assert.rejects(
      loadSummaryClient("1", "30", async () => ({ ...client, ...patch })),
    );
});

test("contacts read every scoped cursor page and do not publish a partial page", async () => {
  const calls: string[] = [];
  const first = Array.from({ length: 100 }, (_, i) => contact(String(i + 100)));
  const result = await loadSummaryContacts("1", "30", async (path) => {
    const url = new URL(path, "https://test.invalid");
    calls.push(path);
    assert.equal(url.searchParams.get("networkId"), "1");
    assert.equal(url.searchParams.get("filter.client_id"), "30");
    assert.equal(url.searchParams.get("pagination"), "cursor");
    assert.equal(url.searchParams.get("filter.active"), null);
    return url.searchParams.get("cursor")
      ? page([contact("300")])
      : page(first, true, "next");
  });
  assert.equal(calls.length, 2);
  assert.equal(result.length, 101);
  await assert.rejects(
    loadSummaryContacts("1", "30", async (path) =>
      path.includes("cursor=")
        ? Promise.reject(new Error("network"))
        : page(first, true, "next"),
    ),
  );
});

test("contacts reject foreign records, duplicate IDs, malformed and repeated cursors", async () => {
  for (const patch of [
    { module: "clients" },
    { network_id: "9" },
    { client_id: "31" },
  ])
    await assert.rejects(
      loadSummaryContacts("1", "30", async () => page([contact("100", patch)])),
    );
  await assert.rejects(
    loadSummaryContacts("1", "30", async () =>
      page([contact("100"), contact("100")]),
    ),
  );
  await assert.rejects(
    loadSummaryContacts("1", "30", async () =>
      page([contact("100")], true, "next"),
    ),
  );
  let index = 0;
  await assert.rejects(
    loadSummaryContacts("1", "30", async () => {
      const records = Array.from({ length: 100 }, (_, i) =>
        contact(String(1000 + index * 100 + i)),
      );
      index++;
      return page(records, true, "next");
    }),
  );
});

test("contacts are active, primary first, newest first and deduplicated by normalized value", () => {
  const records = [
    contact("100", { updatedAt: "2026-09-01T00:00:00Z" }),
    contact("101", {
      is_primary: "1",
      updatedAt: "2026-09-02T00:00:00Z",
      raw_value: "Primary",
    }),
    contact("102", {
      normalized_value: "+15555550102",
      updatedAt: "2026-09-03T00:00:00Z",
    }),
    contact("103", {
      normalized_value: "+15555550103",
      updatedAt: "2026-09-04T00:00:00Z",
    }),
    contact("104", {
      normalized_value: "+15555550104",
      active: "0",
      is_primary: true,
    }),
    contact("105", { normalized_value: "+15555550105", active: undefined }),
    contact("106", { normalized_value: "tel:invalid" }),
    contact("107", {
      kind: "email",
      normalized_value: "DEMO@example.invalid",
      raw_value: "demo@example.invalid",
    }),
    contact("108", { kind: "email", normalized_value: "demo@example.invalid" }),
    contact("109", {
      kind: "email",
      normalized_value: "demo@example.invalid?subject=unsafe",
    }),
  ];
  const { phones, emails } = summaryContacts(records, "1", "30");
  assert.deepEqual(
    phones.map((item) => item.recordID),
    ["101", "103", "102"],
  );
  assert.equal(phones[0].label, "Primary");
  assert.equal(emails.length, 1);
  assert.equal(emails[0].value, "demo@example.invalid");
  assert.equal(records[0].recordID, "100");
  assert.throws(() =>
    summaryContacts([contact("100", { client_id: "31" })], "1", "30"),
  );
});

test("metrics read only the unique client snapshot and preserve absence", async () => {
  const metric: RecordData = {
    recordID: "200",
    module: "client_metrics",
    revision: 1,
    network_id: "1",
    client_id: "30",
    visits_count: 0,
  };
  const result = await loadSummaryMetrics("1", "30", async (path) => {
    assert.match(path, /^\/v1\/records\/client_metrics\?/);
    assert.match(path, /filter.client_id=30/);
    return { records: [metric], total: 1, offset: 0, limit: 2 };
  });
  assert.equal(result, metric);
  assert.equal(
    await loadSummaryMetrics("1", "30", async () => ({
      records: [],
      total: 0,
      offset: 0,
      limit: 2,
    })),
    null,
  );
  for (const patch of [
    { module: "visits" },
    { network_id: "9" },
    { client_id: "31" },
  ])
    await assert.rejects(
      loadSummaryMetrics("1", "30", async () => ({
        records: [{ ...metric, ...patch }],
        total: 1,
        offset: 0,
        limit: 2,
      })),
    );
  await assert.rejects(
    loadSummaryMetrics("1", "30", async () => ({
      records: [metric, metric],
      total: 2,
      offset: 0,
      limit: 2,
    })),
  );
});

test("unknown counts and points remain unknown; explicit zero and exact large minor amounts survive", () => {
  for (const value of [undefined, null, "", " ", -1, 1.5, false, "x"])
    assert.equal(summaryCount(value), "—");
  assert.equal(summaryCount(0), "0");
  assert.equal(summaryCount("9007199254740993"), "9007199254740993");
  assert.equal(summaryCount(Number.MAX_SAFE_INTEGER + 1), "—");
  for (const value of [undefined, null, "", "x"])
    assert.equal(summaryLoyaltyPoints(value), "—");
  assert.equal(summaryLoyaltyPoints("0"), "0,00");
  assert.equal(summaryLoyaltyPoints("12345"), "123,45");
  assert.equal(
    summaryLoyaltyPoints("900719925474099301"),
    "9007199254740993,01",
  );
  assert.equal(summaryLoyaltyPoints(Number.MAX_SAFE_INTEGER + 1), "—");
  assert.doesNotMatch(summaryLoyaltyPoints("12345"), /₽/);
});
