import assert from "node:assert/strict";
import test from "node:test";
import {
  cursorRecordPageKey,
  recordListRequestScope,
} from "@/features/records/record-list-cursor";
import { taskCursorPath } from "./task-list-cursor";

const taskPath = (
  overrides: Partial<Parameters<typeof taskCursorPath>[0]> = {},
) =>
  taskCursorPath({
    networkId: "network-1",
    branchId: "branch-1",
    fixedFilters: {},
    limit: 25,
    q: "Обзвон",
    sort: "due_at",
    direction: "desc",
    ...overrides,
  });

const scope = (basePath: string, actor = "user-1") =>
  recordListRequestScope({
    userId: actor,
    networkId: "network-1",
    branchId: "branch-1",
    module: "sales_tasks",
    timeZone: "Europe/Moscow",
    basePath,
    actorBranches: ["branch-1"],
    actorRoles: ["operator"],
    actorSuperuser: false,
  });

test("task cursor paths keep list/board sort and branch scope without offset or total", () => {
  const list = new URL(taskPath(), "http://localhost");
  assert.equal(list.pathname, "/v1/records/sales_tasks");
  assert.equal(list.searchParams.get("networkId"), "network-1");
  assert.equal(list.searchParams.get("pagination"), "cursor");
  assert.equal(list.searchParams.get("filter.branch_id"), "branch-1");
  assert.equal(list.searchParams.get("q"), "Обзвон");
  assert.equal(list.searchParams.get("sort"), "due_at");
  assert.equal(list.searchParams.get("direction"), "desc");
  assert.equal(list.searchParams.get("limit"), "25");
  assert.equal(list.searchParams.has("offset"), false);

  const board = new URL(
    taskPath({ limit: 100, direction: "asc" }),
    "http://localhost",
  );
  assert.equal(board.searchParams.get("limit"), "100");
  assert.equal(board.searchParams.get("direction"), "asc");
  assert.equal(board.searchParams.has("offset"), false);

  const guarded = new URL(
    taskPath({
      fixedFilters: {
        networkId: "other-network",
        pagination: "offset",
        offset: "50",
        cursor: "old-cursor",
      },
    }),
    "http://localhost",
  ).searchParams;
  assert.equal(guarded.get("networkId"), "network-1");
  assert.equal(guarded.get("pagination"), "cursor");
  assert.equal(guarded.has("offset"), false);
  assert.equal(guarded.has("cursor"), false);
});

test("lead filters override the branch default and late cursors cannot cross task scopes", () => {
  const filtered = taskPath({
    fixedFilters: {
      "filter.client_id": "client-1",
      "filter.lead_id": "lead-1",
    },
  });
  const reversed = taskPath({
    fixedFilters: {
      "filter.lead_id": "lead-1",
      "filter.client_id": "client-1",
    },
  });
  assert.equal(filtered, reversed);
  const query = new URL(filtered, "http://localhost").searchParams;
  assert.equal(query.get("filter.lead_id"), "lead-1");
  assert.equal(query.get("filter.branch_id"), null);

  const firstScope = scope(taskPath());
  const nextScope = scope(taskPath({ q: "Другая", direction: "asc" }));
  assert.notEqual(firstScope, nextScope);
  assert.notEqual(firstScope, scope(taskPath(), "user-2"));
  assert.equal(
    cursorRecordPageKey(
      nextScope,
      taskPath({ q: "Другая", direction: "asc" }),
      1,
      {
        scope: firstScope,
        records: [{ recordID: "1", module: "sales_tasks", revision: 1 }],
        limit: 25,
        hasMore: true,
        nextCursor: "old-cursor",
      },
    ),
    null,
  );
});

test("assignee and branch filters compose in list and board cursor scopes", () => {
  for (const limit of [25, 100]) {
    for (const [branchId, assignee] of [
      ["", ""],
      ["branch-1", ""],
      ["", "user-2"],
      ["branch-1", "user-2"],
    ]) {
      const path = taskPath({ branchId, assignee, limit });
      const query = new URL(path, "http://localhost").searchParams;
      assert.equal(query.get("filter.branch_id"), branchId || null);
      assert.equal(query.get("filter.assigned_to"), assignee || null);
      assert.equal(query.get("q"), "Обзвон");
      assert.equal(query.get("sort"), "due_at");
      assert.equal(query.get("limit"), String(limit));
      assert.equal(query.has("offset"), false);
    }
  }
  const before = scope(taskPath({ assignee: "user-1" }));
  const afterPath = taskPath({ assignee: "user-2" });
  const after = scope(afterPath);
  assert.notEqual(before, after);
  assert.equal(
    cursorRecordPageKey(after, afterPath, 1, {
      scope: before,
      records: [],
      limit: 25,
      hasMore: true,
      nextCursor: "stale",
    }),
    null,
  );
  assert.notEqual(
    scope(taskPath({ branchId: "branch-1" })),
    scope(taskPath({ branchId: "branch-2" })),
  );
});
