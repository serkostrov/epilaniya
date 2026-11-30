import assert from "node:assert/strict";
import test from "node:test";
import {
  groupTasks,
  taskBucket,
  taskBucketLabels,
  taskTimeZoneFor,
  type TaskRecord,
} from "./task-utils";

const task = (values: Partial<TaskRecord>): TaskRecord => ({
  recordID: String(values.recordID ?? "1"),
  module: "sales_tasks",
  revision: 1,
  ...values,
});

test("task buckets use the branch timezone and completion wins over due date", () => {
  const today = "2026-09-13";
  assert.equal(
    taskBucket(
      task({ due_at: "2026-09-12T23:30:00Z" }),
      today,
      "Europe/Moscow",
    ),
    "today",
  );
  assert.equal(
    taskBucket(
      task({ due_at: "2026-09-12T20:59:00Z" }),
      today,
      "Europe/Moscow",
    ),
    "overdue",
  );
  assert.equal(
    taskBucket(
      task({ due_at: "2026-09-12T20:59:00Z", done_at: "2026-09-12T21:00:00Z" }),
      today,
      "Europe/Moscow",
    ),
    "completed",
  );
  assert.equal(taskBucket(task({}), today, "Europe/Moscow"), "no_deadline");
  assert.equal(
    taskBucket(
      task({ due_at: "2026-09-13T21:00:00Z" }),
      today,
      "Europe/Moscow",
    ),
    "later",
  );
});

test("groupTasks preserves every server page record in one board bucket", () => {
  const grouped = groupTasks(
    [
      task({ recordID: "a", due_at: "2026-09-13T10:00:00Z" }),
      task({
        recordID: "b",
        due_at: "2026-09-13T10:00:00Z",
        done_at: "2026-09-13T11:00:00Z",
      }),
      task({ recordID: "c" }),
    ],
    "2026-09-13",
    "UTC",
  );
  assert.deepEqual(
    grouped.today.map((item) => item.recordID),
    ["a"],
  );
  assert.deepEqual(
    grouped.completed.map((item) => item.recordID),
    ["b"],
  );
  assert.deepEqual(
    grouped.no_deadline.map((item) => item.recordID),
    ["c"],
  );
  assert.equal(
    Object.values(grouped).reduce((count, items) => count + items.length, 0),
    3,
  );
  assert.equal(taskBucketLabels.no_deadline, "Без срока");
});

test("uses a task branch timezone before the workspace fallback", () => {
  const branches = [
    {
      recordID: "branch-2",
      module: "branches",
      revision: 1,
      timezone: "Asia/Tokyo",
    },
  ];

  assert.equal(
    taskTimeZoneFor(
      task({ branch_id: "branch-2" }),
      branches,
      "UTC",
      "branch-1",
    ),
    "Asia/Tokyo",
  );
  assert.equal(
    taskTimeZoneFor(undefined, branches, "UTC", "branch-2"),
    "Asia/Tokyo",
  );
});
