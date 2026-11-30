import test from "node:test";
import assert from "node:assert/strict";
import { recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  recordListRequestScope,
  recordListSelectionScope,
  validateCursorRecordPage,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";
import {
  readListState,
  updateListSearchParams,
} from "@/features/records/use-list-state";

const row = (id: string, revision = 1): RecordData => ({
  recordID: id,
  module: "clients",
  revision,
});
const page = (
  scope: string,
  records: RecordData[],
  nextCursor: string | null,
): ScopedCursorPage => ({
  scope,
  records,
  limit: 2,
  hasMore: nextCursor !== null,
  nextCursor,
});
const context = {
  userId: "user-1",
  networkId: "network-1",
  branchId: "branch-1",
  module: "clients",
  timeZone: "Europe/Moscow",
  basePath: recordPath("clients", "network-1", {
    pagination: "cursor",
    limit: 25,
    sort: "recordID",
    direction: "desc",
    "filter.branch_id": "branch-1",
  }),
  actorBranches: ["branch-2", "branch-1"],
  actorRoles: ["role-2", "role-1"],
  actorEmployeeId: "employee-1",
  actorSuperuser: false,
  readableModules: ["clients", "sales"],
};

test("cursor URL state ignores and removes obsolete offset without losing filters or tab", () => {
  const input = new URLSearchParams(
    "tab=archive&q=Ivan&from=2026-09-01&offset=75&limit=50&sort=createdAt",
  );
  const state = readListState(input, "recordID", "cursor");
  assert.equal(state.offset, 0);
  assert.equal(state.limit, 50);
  assert.equal(state.filters.q, "Ivan");
  const updated = updateListSearchParams(
    input,
    "recordID",
    { filters: { ...state.filters, q: "Anna" }, limit: 100 },
    "cursor",
  );
  assert.equal(updated.get("offset"), null);
  assert.equal(updated.get("tab"), "archive");
  assert.equal(updated.get("from"), "2026-09-01");
  assert.equal(updated.get("q"), "Anna");
  assert.equal(updated.get("limit"), "100");
  assert.equal(readListState(input, "recordID", "offset").offset, 75);
});

test("user, network, branch, module, query, ACL or immediate filters change the list scope", () => {
  const scope = recordListRequestScope(context);
  assert.equal(
    recordListRequestScope({
      ...context,
      actorBranches: [...context.actorBranches].reverse(),
      actorRoles: [...context.actorRoles].reverse(),
    }),
    scope,
  );
  for (const changed of [
    { userId: "user-2" },
    { networkId: "network-2" },
    { branchId: "branch-2" },
    { module: "sales" },
    { timeZone: "UTC" },
    { basePath: `${context.basePath}&q=Anna` },
    { basePath: context.basePath.replace("limit=25", "limit=50") },
    { basePath: context.basePath.replace("direction=desc", "direction=asc") },
    { actorBranches: ["branch-1"] },
    { actorRoles: ["role-1"] },
    { actorEmployeeId: "employee-2" },
    { actorSuperuser: true },
    { readableModules: ["clients"] },
  ])
    assert.notEqual(recordListRequestScope({ ...context, ...changed }), scope);
  assert.notEqual(
    recordListSelectionScope(scope, '{"q":"Ivan"}'),
    recordListSelectionScope(scope, '{"q":"Anna"}'),
  );
});

test("next page key uses only a cursor from the same scope", () => {
  const scope = recordListRequestScope(context);
  const first = cursorRecordPageKey(scope, context.basePath, 0, null);
  assert.deepEqual(first, ["record-list-cursor", scope, context.basePath]);
  const second = cursorRecordPageKey(
    scope,
    context.basePath,
    1,
    page(scope, [row("1"), row("2")], "cursor+/="),
  );
  assert.equal(
    new URL(second![2], "http://localhost").searchParams.get("cursor"),
    "cursor+/=",
  );
  assert.equal(
    new URL(second![2], "http://localhost").searchParams.has("offset"),
    false,
  );
  assert.equal(
    cursorRecordPageKey(
      scope,
      context.basePath,
      1,
      page("old-scope", [row("1")], "old-cursor"),
    ),
    null,
  );
  assert.equal(
    cursorRecordPageKey(
      scope,
      context.basePath,
      1,
      page(scope, [row("1")], null),
    ),
    null,
  );
});

test("late pages stay hidden; duplicate rows and cursor cycles cannot extend the list", () => {
  const scope = recordListRequestScope(context);
  assert.deepEqual(
    collectCursorRecords([page("old-scope", [row("1")], null)], scope),
    { records: [], hasMore: false, unstable: false },
  );
  const gathered = collectCursorRecords(
    [
      page(scope, [row("1"), row("2")], "next"),
      page(scope, [row("2", 2), row("3")], "next"),
    ],
    scope,
  );
  assert.deepEqual(
    gathered.records.map((record) => record.recordID),
    ["1", "2", "3"],
  );
  assert.equal(gathered.records[1].revision, 2);
  assert.equal(gathered.hasMore, false);
  assert.equal(gathered.unstable, true);
});

test("malformed cursor responses fail before they can enter the list", () => {
  assert.throws(
    () =>
      validateCursorRecordPage(
        { records: [row("1")], limit: 2, hasMore: true, nextCursor: null },
        2,
      ),
    /некорректную страницу/,
  );
  assert.throws(
    () =>
      validateCursorRecordPage(
        { records: [row("1")], limit: 2, hasMore: false, nextCursor: "extra" },
        2,
      ),
    /некорректную страницу/,
  );
  assert.deepEqual(
    validateCursorRecordPage(
      {
        records: [row("1")],
        limit: 2,
        hasMore: false,
        nextCursor: null,
      } satisfies CursorRecordPage,
      2,
    ).records.map((record) => record.recordID),
    ["1"],
  );
});
