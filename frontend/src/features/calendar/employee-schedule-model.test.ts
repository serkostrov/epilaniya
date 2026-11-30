import test from "node:test";
import assert from "node:assert/strict";
import {
  intervalsForDay,
  scheduleWeek,
  scheduleRequests,
  sameScheduleTarget,
  scheduleContextKey,
} from "./employee-schedule-model";
import type { RecordData } from "../../lib/types";
const context = {
  userId: "1",
  networkId: "2",
  employeeId: "3",
  branchId: "4",
  timeZone: "Europe/Moscow",
};
const interval: RecordData = {
  recordID: "5",
  module: "work_intervals",
  revision: 7,
  network_id: "2",
  employee_id: "3",
  branch_id: "4",
  kind: "work",
  starts_at: "2026-09-30T20:00:00Z",
  ends_at: "2026-10-01T01:00:00Z",
};
test("week query includes cross-midnight intervals and uses branch timezone", () => {
  const week = scheduleWeek("2026-10-01", context.timeZone);
  assert.deepEqual(week.days, [
    "2026-09-28",
    "2026-09-29",
    "2026-09-30",
    "2026-10-01",
    "2026-10-02",
    "2026-10-03",
    "2026-10-04",
  ]);
  assert.equal(week.from, "2026-09-27T21:00:00Z");
  assert.equal(week.to, "2026-10-04T21:00:00Z");
  assert.deepEqual(
    intervalsForDay([interval], "2026-09-30", context).map(
      ({ startsAt, endsAt }) => [startsAt, endsAt],
    ),
    [["23:00", "24:00"]],
  );
  assert.deepEqual(
    intervalsForDay([interval], "2026-10-01", context).map(
      ({ startsAt, endsAt }) => [startsAt, endsAt],
    ),
    [["00:00", "04:00"]],
  );
  assert.equal(intervalsForDay([interval], "2026-10-02", context).length, 0);
});
test("foreign employee/branch/network intervals never enter the week", () => {
  assert.equal(
    intervalsForDay(
      [
        { ...interval, branch_id: "9" },
        { ...interval, employee_id: "9" },
        { ...interval, network_id: "9" },
      ],
      "2026-10-01",
      context,
    ).length,
    0,
  );
  for (const key of [
    "userId",
    "networkId",
    "branchId",
    "employeeId",
    "timeZone",
  ] as const)
    assert.notEqual(
      scheduleContextKey(context),
      scheduleContextKey({ ...context, [key]: "different" }),
    );
});
test("selected days become distinct exact commands; no implicit schedule", () => {
  assert.throws(() =>
    scheduleRequests(context, ["2026-10-01"], "", "", "work", ""),
  );
  assert.throws(() =>
    scheduleRequests(context, [], "09:00", "20:00", "work", ""),
  );
  assert.throws(() =>
    scheduleRequests(context, ["2026-10-01"], "20:00", "09:00", "work", ""),
  );
  const requests = scheduleRequests(
    context,
    ["2026-10-02", "2026-10-01", "2026-10-01"],
    "09:00",
    "20:00",
    "work",
    " согласовано ",
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0].startsAt, "2026-10-01T06:00:00Z");
  assert.equal(requests[1].endsAt, "2026-10-02T17:00:00Z");
  assert.equal(requests[0].note, "согласовано");
  assert.equal(sameScheduleTarget(requests[0], context), true);
  assert.equal(
    sameScheduleTarget({ ...requests[0], employeeId: "9" }, context),
    false,
  );
  assert.equal(
    sameScheduleTarget({ ...requests[0], resourceId: "8" }, context),
    false,
  );
});
test("editing keeps record revision and rejects foreign context", () => {
  const [request] = scheduleRequests(
    context,
    ["2026-10-01"],
    "12:00",
    "13:00",
    "break",
    "",
    interval,
  );
  assert.equal(request.intervalId, interval.recordID);
  assert.equal(request.expectedRevision, 7);
  assert.throws(() =>
    scheduleRequests(context, ["2026-10-01"], "12:00", "13:00", "break", "", {
      ...interval,
      branch_id: "9",
    }),
  );
});
test("DST gaps/ambiguities fail instead of silently changing operator times", () => {
  const berlin = { ...context, timeZone: "Europe/Berlin" };
  assert.throws(() =>
    scheduleRequests(berlin, ["2026-03-29"], "02:30", "04:00", "work", ""),
  );
  assert.throws(() =>
    scheduleRequests(berlin, ["2026-10-25"], "02:30", "04:00", "work", ""),
  );
});

test("removal includes selected work and break intervals, preserves unselected days and carries exact revisions", async () => {
  const { scheduleRemoval } = await import("./employee-schedule-model");
  assert.throws(() => scheduleRemoval(context, ["2026-09-30"], [interval]));
  const request = scheduleRemoval(
    context,
    ["2026-09-30", "2026-10-01"],
    [
      interval,
      { ...interval, recordID: "6", kind: "break" },
      {
        ...interval,
        recordID: "7",
        starts_at: "2026-10-02T06:00:00Z",
        ends_at: "2026-10-02T07:00:00Z",
      },
    ],
  );
  assert.equal(request.mode, "work_interval_delete");
  assert.deepEqual(request.intervals, [
    { intervalId: "5", expectedRevision: 7 },
    { intervalId: "6", expectedRevision: 7 },
  ]);
  assert.throws(() => scheduleRemoval(context, ["2026-10-02"], [interval]));
});

test("saved schedule requires matching workflow, subject, version and full interval", async () => {
  const { confirmedScheduleInterval, confirmedScheduleRemoval } =
    await import("./employee-schedule-model");
  const [request] = scheduleRequests(
    context,
    ["2026-10-01"],
    "09:00",
    "20:00",
    "work",
    "",
    interval,
  );
  const saved = {
    ...interval,
    revision: 8,
    starts_at: request.startsAt,
    ends_at: request.endsAt,
  };
  const outcome = { ok: true, workflow: "WF-04", result: { interval: saved } };
  assert.equal(confirmedScheduleInterval(outcome, request), true);
  assert.equal(
    confirmedScheduleInterval({ ...outcome, workflow: "WF-29" }, request),
    false,
  );
  assert.equal(
    confirmedScheduleInterval(
      { ...outcome, result: { interval: { ...saved, employee_id: "9" } } },
      request,
    ),
    false,
  );
  assert.equal(
    confirmedScheduleInterval({ ...outcome, result: { interval } }, request),
    false,
  );
  const removal = {
    networkId: "2",
    branchId: "4",
    employeeId: "3",
    mode: "work_interval_delete" as const,
    intervals: [{ intervalId: "5", expectedRevision: 7 }],
  };
  assert.equal(
    confirmedScheduleRemoval(
      { ok: true, workflow: "WF-04", result: { removedIntervalIds: ["5"] } },
      removal,
    ),
    true,
  );
  assert.equal(
    confirmedScheduleRemoval(
      { ok: true, workflow: "WF-04", result: { removedIntervalIds: ["9"] } },
      removal,
    ),
    false,
  );
});

test("stored recovery rejects malformed times and unversioned removals", async () => {
  const { validStoredScheduleRequest } =
    await import("./employee-schedule-model");
  assert.equal(
    validStoredScheduleRequest({
      networkId: "2",
      branchId: "4",
      employeeId: "3",
      mode: "work_interval_delete",
      intervals: [{ intervalId: "5", expectedRevision: 7 }],
    }),
    true,
  );
  assert.equal(
    validStoredScheduleRequest({
      networkId: "2",
      branchId: "4",
      employeeId: "3",
      mode: "work_interval_delete",
      intervals: [{ intervalId: "5" }],
    }),
    false,
  );
  assert.equal(
    validStoredScheduleRequest({
      networkId: "2",
      branchId: "4",
      employeeId: "3",
      mode: "work_interval",
      kind: "work",
      startsAt: "bad",
      endsAt: "bad",
    }),
    false,
  );
});

test("single break removal targets only the selected scoped revision", async () => {
  const { scheduleBreakRemoval } = await import("./employee-schedule-model");
  const selected = { ...interval, recordID: "6", kind: "break" };
  assert.deepEqual(scheduleBreakRemoval(context, selected), {
    networkId: context.networkId,
    branchId: context.branchId,
    employeeId: context.employeeId,
    mode: "work_interval_delete",
    intervals: [{ intervalId: "6", expectedRevision: 7 }],
  });
  for (const invalid of [
    { ...selected, kind: "work" },
    { ...selected, kind: "online_block" },
    { ...selected, network_id: "9" },
    { ...selected, branch_id: "9" },
    { ...selected, employee_id: "9" },
    { ...selected, resource_id: "9" },
    { ...selected, revision: 0 },
    { ...selected, revision: NaN },
  ])
    assert.throws(() => scheduleBreakRemoval(context, invalid));
});

test("break removal retry preserves the operation and presentation separately from the wire body", async () => {
  const { scheduleBreakRemoval } = await import("./employee-schedule-model");
  const { prepareIntent, persistIntent, readIntent } =
    await import("../commands/intent");
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const scope = {
    userId: context.userId,
    networkId: context.networkId,
    code: "WF-04",
  };
  const request = scheduleBreakRemoval(context, { ...interval, kind: "break" });
  const original = {
    ...prepareIntent(scope, request, null, "operation-break-123"),
    presentation: "schedule-break-removal" as const,
  };
  persistIntent(storage, original);
  const restored = readIntent(storage, scope)!;
  const retry = prepareIntent(scope, request, restored);
  assert.equal(retry.key, original.key);
  assert.deepEqual(retry.request, request);
  assert.equal(retry.presentation, "schedule-break-removal");
  assert.throws(() =>
    prepareIntent(
      scope,
      { ...request, intervals: [{ intervalId: "9", expectedRevision: 7 }] },
      restored,
    ),
  );
});
