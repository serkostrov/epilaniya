import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData, Schema } from "@/lib/types";
import {
  calendarReferenceScope,
  loadCalendarReferenceLabels,
  type CalendarReferenceRequest,
} from "./calendar-clients-loader";
const schema = {
  modules: [
    {
      handle: "employees",
      fields: [],
      label: "Сотрудники",
      writeMode: "command",
    },
  ],
  workflows: [],
  permissions: {
    actions: [],
    editableModules: [],
    readableModules: ["employees"],
  },
  actor: {
    id: "1",
    networkId: "2",
    branches: ["3"],
    roles: [],
    superuser: false,
  },
} satisfies Schema;
const request: CalendarReferenceRequest = {
  userId: "1",
  networkId: "2",
  branchId: "3",
  module: "employees",
  ids: ["4"],
  schema,
};
const row: RecordData = {
  recordID: "4",
  module: "employees",
  revision: 1,
  network_id: "2",
  full_name: "  Связанный сотрудник  ",
  status: "inactive",
};
const page = (records: RecordData[]) => ({
  records,
  total: records.length,
  offset: 0,
  limit: 100,
});
test("exact referenced staff is read in complete chunks without active filtering", async () => {
  const ids = Array.from({ length: 205 }, (_, i) => String(i + 4));
  const paths: string[] = [];
  const snapshot = await loadCalendarReferenceLabels(
    { ...request, ids },
    async (path) => {
      paths.push(path);
      const url = new URL(path, "https://test.invalid");
      assert.equal(url.searchParams.get("networkId"), "2");
      assert.equal(url.searchParams.has("filter.status"), false);
      const chunk = url.searchParams.get("ids")!.split(",");
      assert.ok(chunk.length <= 100);
      return page(chunk.map((recordID) => ({ ...row, recordID })));
    },
  );
  assert.equal(paths.length, 3);
  assert.equal(snapshot.records.length, 205);
  assert.equal(snapshot.labels["4"], "Связанный сотрудник");
  assert.equal(snapshot.records[0].status, "inactive");
});
test("missing visible references stay missing; forbidden and empty requests do not scan", async () => {
  let calls = 0;
  const read = async () => {
    calls++;
    return page([]);
  };
  assert.deepEqual(
    (await loadCalendarReferenceLabels(request, read)).labels,
    {},
  );
  assert.equal(calls, 1);
  await loadCalendarReferenceLabels({ ...request, ids: [] }, read);
  await loadCalendarReferenceLabels(
    {
      ...request,
      schema: {
        ...schema,
        permissions: { ...schema.permissions, readableModules: [] },
      },
    },
    read,
  );
  assert.equal(calls, 1);
});
test("foreign, duplicate, unrequested and partial reference payloads fail closed", async () => {
  for (const records of [
    [{ ...row, network_id: "20" }],
    [{ ...row, module: "clients" }],
    [{ ...row, recordID: "40" }],
    [row, row],
  ])
    await assert.rejects(
      loadCalendarReferenceLabels(request, async () => page(records)),
    );
  await assert.rejects(
    loadCalendarReferenceLabels(request, async () => ({
      ...page([row]),
      total: 2,
    })),
  );
});
test("reference scope includes user/network/branch/IDs/permissions and canonicalizes ID order", () => {
  const scope = calendarReferenceScope(request);
  for (const changed of [
    { ...request, userId: "10" },
    { ...request, networkId: "20" },
    { ...request, branchId: "30" },
    { ...request, ids: ["40"] },
    {
      ...request,
      schema: {
        ...schema,
        permissions: { ...schema.permissions, readableModules: [] },
      },
    },
  ])
    assert.notEqual(calendarReferenceScope(changed), scope);
  assert.equal(
    calendarReferenceScope({ ...request, ids: ["5", "4", "4"] }),
    calendarReferenceScope({ ...request, ids: ["4", "5"] }),
  );
});
