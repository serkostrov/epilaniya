import test from "node:test";
import assert from "node:assert/strict";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  recordListRequestScope,
  type CursorPageKey,
} from "@/features/records/record-list-cursor";
import { leadListCursorPath, loadLeadListPage } from "./lead-list-cursor";

const filters = { q: "Анна +7", branch: "30", owner: "40" };
const sort = { key: "createdAt", direction: "desc" as const };
const basePath = leadListCursorPath("20", filters, sort);
const context = {
  userId: "10",
  networkId: "20",
  branchId: "30",
  module: "leads",
  timeZone: "Europe/Moscow",
  basePath,
  actorBranches: ["30", "31"],
  actorRoles: ["manager"],
  actorEmployeeId: "40",
  actorSuperuser: false,
  readableModules: ["leads", "clients"],
};
const scope = recordListRequestScope(context);
const row = (id: number, revision = 1): RecordData => ({
  recordID: String(id),
  module: "leads",
  network_id: "20",
  branch_id: "30",
  responsible_employee_id: "40",
  createdAt: "2026-09-28T10:00:00Z",
  revision,
});
const page = (
  records: RecordData[],
  nextCursor: string | null = null,
): CursorRecordPage => ({
  records,
  limit: 50,
  hasMore: nextCursor !== null,
  nextCursor,
});
const firstKey = cursorRecordPageKey(scope, basePath, 0, null)!;

function query(path: string) {
  return new URL(path, "http://localhost").searchParams;
}

test("lead list retains search, branch, owner and sorting in a cursor-only query", () => {
  const params = query(basePath);
  assert.equal(params.get("pagination"), "cursor");
  assert.equal(params.get("limit"), "50");
  assert.equal(params.has("offset"), false);
  assert.equal(params.get("q"), filters.q);
  assert.equal(params.get("filter.branch_id"), "30");
  assert.equal(params.get("filter.responsible_employee_id"), "40");
  assert.equal(params.get("sort"), "createdAt");
  assert.equal(params.get("direction"), "desc");
  const all = query(
    leadListCursorPath(
      "20",
      { q: "", branch: "", owner: "" },
      {
        key: "next_contact_at",
        direction: "asc",
      },
    ),
  );
  assert.equal(all.has("filter.branch_id"), false);
  assert.equal(all.has("filter.responsible_employee_id"), false);
  assert.equal(all.has("q"), false);
  assert.equal(all.get("sort"), "next_contact_at");
  assert.equal(all.get("direction"), "asc");
});

test("next requests follow returned cursors and a refreshed first page replaces the old boundary", async () => {
  const first = await loadLeadListPage(firstKey, async () =>
    page(
      Array.from({ length: 50 }, (_, index) => row(200 - index)),
      "after151",
    ),
  );
  const secondKey = cursorRecordPageKey(scope, basePath, 1, first)!;
  assert.equal(query(secondKey[2]).get("cursor"), "after151");
  const second = await loadLeadListPage(secondKey, async () =>
    page([row(150)]),
  );
  assert.equal(collectCursorRecords([first, second], scope).records.length, 51);
  assert.equal(cursorRecordPageKey(scope, basePath, 2, second), null);

  // New arrivals before an existing page must move the next request's boundary.
  const refreshed = await loadLeadListPage(firstKey, async () =>
    page(
      Array.from({ length: 50 }, (_, index) => row(201 - index)),
      "after152",
    ),
  );
  const refreshedKey = cursorRecordPageKey(scope, basePath, 1, refreshed)!;
  assert.notEqual(refreshedKey[2], secondKey[2]);
  assert.equal(query(refreshedKey[2]).get("cursor"), "after152");
  const refreshedTail = await loadLeadListPage(refreshedKey, async () =>
    page([row(151), row(150)]),
  );
  const collected = collectCursorRecords([refreshed, refreshedTail], scope);
  assert.deepEqual(
    collected.records.map((record) => record.recordID),
    Array.from({ length: 52 }, (_, index) => String(201 - index)),
  );
  assert.equal(collected.unstable, false);
  assert.equal(collected.hasMore, false);
});

test("late lead pages cannot appear after user, network, branch, filter, sort or ACL changes", async () => {
  let release!: (page: CursorRecordPage) => void;
  const pending = loadLeadListPage(
    firstKey,
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  release(page([row(1)]));
  const late = await pending;
  for (const changed of [
    { userId: "11" },
    { networkId: "21" },
    { branchId: "31" },
    { actorRoles: ["finance"] },
    { actorBranches: ["31"] },
    { actorEmployeeId: "41" },
    { actorSuperuser: true },
    { readableModules: ["clients"] },
    { basePath: leadListCursorPath("20", { ...filters, branch: "31" }, sort) },
    { basePath: leadListCursorPath("20", { ...filters, q: "Борис" }, sort) },
    { basePath: leadListCursorPath("20", { ...filters, owner: "41" }, sort) },
    {
      basePath: leadListCursorPath("20", filters, {
        ...sort,
        direction: "asc",
      }),
    },
  ]) {
    const current = recordListRequestScope({ ...context, ...changed });
    assert.notEqual(current, scope);
    assert.deepEqual(collectCursorRecords([late], current), {
      records: [],
      hasMore: false,
      unstable: false,
    });
    assert.equal(cursorRecordPageKey(current, basePath, 1, late), null);
  }
});

test("moving or revised leads never render duplicate rows across pages", async () => {
  const first = await loadLeadListPage(firstKey, async () =>
    page(
      Array.from({ length: 50 }, (_, index) => row(200 - index)),
      "next",
    ),
  );
  const secondKey = cursorRecordPageKey(scope, basePath, 1, first)!;
  const second = await loadLeadListPage(secondKey, async () =>
    page([row(151, 2), row(150)]),
  );
  const collected = collectCursorRecords([first, second], scope);
  assert.equal(collected.records.length, 51);
  assert.equal(
    collected.records.find((record) => record.recordID === "151")?.revision,
    2,
  );
  assert.equal(collected.unstable, true);
  assert.equal(collected.hasMore, false);
});

test("the loader rejects malformed, wrong-module or out-of-filter records before caching", async () => {
  for (const invalid of [
    { ...page([row(1)]), limit: 100 },
    { ...page([row(1)]), hasMore: true, nextCursor: null },
    page([{ ...row(1), module: "clients" }]),
    page([{ ...row(1), network_id: "21" }]),
    page([{ ...row(1), branch_id: "31" }]),
    page([{ ...row(1), responsible_employee_id: "41" }]),
    page([{ ...row(1), recordID: "not-an-id" }]),
    page([{ ...row(1), revision: Number.NaN }]),
  ]) {
    await assert.rejects(loadLeadListPage(firstKey, async () => invalid));
  }
  const allPath = leadListCursorPath(
    "20",
    { ...filters, branch: "", owner: "" },
    sort,
  );
  const allKey: CursorPageKey = ["record-list-cursor", scope, allPath];
  const all = await loadLeadListPage(allKey, async () =>
    page([{ ...row(1), branch_id: "31", responsible_employee_id: "41" }]),
  );
  assert.equal(all.records.length, 1);
});
