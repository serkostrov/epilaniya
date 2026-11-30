import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData, Schema } from "@/lib/types";
import {
  resolveSummaryClient,
  summaryResolutionScope,
  scopedSummaryValue,
} from "./visit-client-summary-model";

const schema = {
  modules: ["clients", "legacy_visits"].map((handle) => ({
    handle,
    fields: [],
    label: handle,
    writeMode: "command",
  })),
  workflows: [],
  permissions: {
    actions: ["WF-05"],
    editableModules: [],
    readableModules: ["clients", "legacy_visits"],
  },
  actor: {
    id: "1",
    networkId: "2",
    branches: ["3"],
    roles: [],
    superuser: false,
  },
} satisfies Schema;
const context = { userId: "1", networkId: "2", branchId: "3", schema };
const visit: RecordData = {
  recordID: "4",
  module: "visits",
  revision: 1,
  network_id: "2",
  branch_id: "3",
  client_id: null,
  client_name_snapshot: "Клиент исходной записи",
  source_legacy_visit_id: "5",
};
const legacy: RecordData = {
  recordID: "5",
  module: "legacy_visits",
  revision: 2,
  network_id: "2",
  branch_id: "3",
  visit_id: "4",
  effective_client_id: null,
  client_candidate_id: "6",
};

test("an existing CRM visit reference owns identity and does not read a source fallback", async () => {
  let reads = 0;
  assert.deepEqual(
    await resolveSummaryClient(
      { ...visit, client_id: "7" },
      context,
      async () => {
        reads++;
        return legacy;
      },
    ),
    { kind: "linked", clientId: "7", snapshot: "Клиент" },
  );
  assert.equal(reads, 0);
});
test("exact authoritative source identity is a separate readonly context and never patches the visit", async () => {
  const before = JSON.stringify(visit);
  assert.deepEqual(
    await resolveSummaryClient(visit, context, async (path) => {
      assert.equal(path, "/v1/records/legacy_visits/5?networkId=2");
      return legacy;
    }),
    {
      kind: "confirmed-source",
      clientId: "6",
      snapshot: "Клиент исходной записи",
    },
  );
  assert.equal(JSON.stringify(visit), before);
  assert.equal(
    (
      await resolveSummaryClient(visit, context, async () => ({
        ...legacy,
        effective_client_id: "8",
      }))
    ).clientId,
    "8",
  );
});
test("absence or unreadable source remains explicitly unlinked without name or contact lookup", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return { ...legacy, client_candidate_id: undefined };
  };
  assert.equal(
    (await resolveSummaryClient(visit, context, read)).kind,
    "unlinked",
  );
  assert.equal(reads, 1);
  reads = 0;
  for (const row of [
    { ...visit, source_legacy_visit_id: null },
    { ...visit, source_legacy_visit_id: "0" },
  ])
    assert.equal(
      (await resolveSummaryClient(row, context, read)).kind,
      "unlinked",
    );
  assert.equal(
    (
      await resolveSummaryClient(
        visit,
        {
          ...context,
          schema: {
            ...schema,
            permissions: {
              ...schema.permissions,
              readableModules: ["clients"],
            },
          },
        },
        read,
      )
    ).kind,
    "unlinked",
  );
  assert.equal(reads, 0);
});
test("foreign/malformed source IDs, module, branch, network, backlink and revision fail closed", async () => {
  for (const patch of [
    { recordID: "50" },
    { module: "visits" },
    { network_id: "20" },
    { branch_id: "30" },
    { visit_id: "40" },
    { visit_id: null },
    { revision: 0 },
    { revision: "1" },
    { client_candidate_id: 6 },
    { effective_client_id: "0" },
  ])
    await assert.rejects(
      resolveSummaryClient(
        visit,
        context,
        async () => ({ ...legacy, ...patch }) as RecordData,
      ),
    );
  await assert.rejects(
    resolveSummaryClient(
      { ...visit, client_id: "malformed" },
      context,
      async () => legacy,
    ),
  );
  await assert.rejects(
    resolveSummaryClient(
      { ...visit, network_id: "20" },
      context,
      async () => legacy,
    ),
  );
});
test("late source responses cannot publish after entity, source ID, revision or permission changes", async () => {
  let done!: (record: RecordData) => void;
  const pending = new Promise<RecordData>((resolve) => {
    done = resolve;
  });
  const scope = summaryResolutionScope(visit, context);
  const task = resolveSummaryClient(visit, context, () => pending);
  done(legacy);
  const data = { scope, value: await task };
  assert.equal(scopedSummaryValue(data, scope)?.kind, "confirmed-source");
  for (const patch of [
    { recordID: "40" },
    { source_legacy_visit_id: "50" },
    { revision: 2 },
    { client_id: "7" },
  ])
    assert.equal(
      scopedSummaryValue(
        data,
        summaryResolutionScope({ ...visit, ...patch }, context),
      ),
      undefined,
    );
  assert.equal(
    scopedSummaryValue(
      data,
      summaryResolutionScope(visit, {
        ...context,
        schema: {
          ...schema,
          permissions: { ...schema.permissions, readableModules: [] },
        },
      }),
    ),
    undefined,
  );
});
