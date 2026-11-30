import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "@/lib/api";
import type { ActionOutcome, RecordData, CursorRecordPage } from "@/lib/types";
import {
  persistIntent,
  prepareIntent,
  readIntent,
  type IntentStorage,
} from "@/features/commands/intent";
import { AppointmentCard, CalendarBoard } from "./calendar-board";
import {
  CalendarRescheduleSession,
  confirmedRescheduleDuration,
  loadRescheduleItems,
  rescheduleDestination,
  rescheduleIntentScope,
  reschedulePreviewConflict,
  rescheduleRequest,
  validateRescheduleRecord,
  type RescheduleContext,
} from "./calendar-reschedule-model";
const record: RecordData = {
  recordID: "501",
  module: "visits",
  network_id: "1",
  branch_id: "11",
  employee_id: "301",
  revision: 4,
  starts_at: "2026-10-01T06:00:00Z",
  ends_at: "2026-10-01T07:30:00Z",
  duration_minutes: 90,
  state_id: "601",
};
const context: RescheduleContext = {
  userId: "71",
  networkId: "1",
  branchId: "11",
  timeZone: "Europe/Moscow",
  allowedBranchIds: ["11"],
  actions: ["WF-05"],
  record,
  schema: {
    type: "object",
    additionalProperties: false,
    required: [
      "networkId",
      "mode",
      "visitId",
      "expectedRevision",
      "branchId",
      "employeeId",
      "startsAt",
    ],
    properties: {
      networkId: { type: "string" },
      mode: { const: "move" },
      visitId: { type: "string" },
      expectedRevision: { type: "integer", minimum: 1 },
      branchId: { type: "string" },
      employeeId: { type: "string" },
      startsAt: { type: "string", format: "date-time" },
    },
  },
};
const target = rescheduleDestination(
  { date: "2026-10-01", time: "13:00", employeeId: "301" },
  context.timeZone,
  90,
);
function storage(): IntentStorage {
  const rows = new Map<string, string>();
  return {
    getItem: (key) => rows.get(key) ?? null,
    setItem: (key, value) => {
      rows.set(key, value);
    },
    removeItem: (key) => {
      rows.delete(key);
    },
  };
}
function receipt(request: Record<string, unknown>): ActionOutcome {
  return {
    ok: true,
    workflow: "WF-05",
    result: {
      visit: {
        ...record,
        branch_id: request.branchId,
        employee_id: request.employeeId,
        revision: Number(request.expectedRevision) + 1,
        starts_at: request.startsAt,
        ends_at: new Date(
          Date.parse(String(request.startsAt)) + 90 * 60000,
        ).toISOString(),
      },
    },
  };
}
const states: RecordData[] = [
  {
    recordID: "601",
    module: "lifecycle_states",
    network_id: "1",
    revision: 1,
    is_terminal: false,
    occupies_slot: true,
  },
];
const assignments: RecordData[] = [
  {
    recordID: "701",
    module: "employee_branches",
    network_id: "1",
    branch_id: "11",
    employee_id: "301",
    active: true,
    can_receive_visits: true,
    valid_from: "2026-01-01",
    valid_to: "2026-12-31",
    revision: 1,
  },
];
const work: RecordData[] = [
  {
    recordID: "801",
    module: "work_intervals",
    network_id: "1",
    branch_id: "11",
    employee_id: "301",
    kind: "work",
    starts_at: "2026-10-01T05:00:00Z",
    ends_at: "2026-10-01T16:00:00Z",
    revision: 1,
  },
];
const preview = {
  record,
  destination: target,
  networkId: "1",
  branchId: "11",
  visits: [record],
  states,
  assignments,
  work,
  timeZone: context.timeZone,
};
test("duration is confirmed by both stored minutes and real ends; no default", () => {
  assert.equal(confirmedRescheduleDuration(record), 90);
  for (const patch of [
    { ends_at: null },
    { duration_minutes: 60 },
    { duration_minutes: 0 },
    { ends_at: "broken" },
    { duration_minutes: 90.5 },
    { duration_minutes: 1441 },
  ])
    assert.equal(confirmedRescheduleDuration({ ...record, ...patch }), null);
  assert.equal(target.startsAt, "2026-10-01T10:00:00Z");
  assert.equal(target.endsAt, "2026-10-01T11:30:00Z");
  assert.throws(() =>
    rescheduleDestination(
      { date: "2026-03-29", time: "02:30", employeeId: "301" },
      "Europe/Berlin",
      90,
    ),
  );
});
test("source identity, branches, revision and permission checked before request", () => {
  for (const patch of [
    { network_id: "2" },
    { branch_id: "12" },
    { module: "legacy_visits" },
    { revision: 0 },
    { revision: 4.5 },
    { ends_at: null },
  ])
    assert.throws(() =>
      validateRescheduleRecord({ ...record, ...patch }, context),
    );
  assert.throws(() =>
    validateRescheduleRecord(record, { ...context, allowedBranchIds: [] }),
  );
  assert.throws(() =>
    validateRescheduleRecord(record, { ...context, actions: [] }),
  );
  assert.throws(() => validateRescheduleRecord(record, context, "502"));
  assert.deepEqual(rescheduleRequest(context, target), {
    networkId: "1",
    mode: "move",
    visitId: "501",
    expectedRevision: 4,
    branchId: "11",
    employeeId: "301",
    startsAt: target.startsAt,
  });
});
test("preview excludes only its own visit and uses half-open boundaries", () => {
  assert.equal(reschedulePreviewConflict(preview), null);
  assert.equal(
    reschedulePreviewConflict({
      ...preview,
      visits: [
        {
          ...record,
          recordID: "502",
          starts_at: target.endsAt,
          ends_at: "2026-10-01T12:00:00Z",
        },
      ],
    }),
    null,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      visits: [
        {
          ...record,
          recordID: "502",
          starts_at: target.startsAt,
          ends_at: target.endsAt,
        },
      ],
    })!,
    /занят/,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      visits: [{ ...record, recordID: "502", ends_at: null }],
    })!,
    /неуточнённым/,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      visits: [{ ...record, recordID: "502", state_id: "999" }],
    })!,
    /статус/,
  );
});
test("preview rejects break, missing work, terminal source and dated assignment", () => {
  assert.match(reschedulePreviewConflict({ ...preview, work: [] })!, /рабочее/);
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      work: [
        ...work,
        {
          ...work[0],
          kind: "break",
          starts_at: target.startsAt,
          ends_at: target.endsAt,
        },
      ],
    })!,
    /перерывом/,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      states: [{ ...states[0], is_terminal: true }],
    })!,
    /возможность/,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      assignments: [{ ...assignments[0], valid_to: "2026-09-30" }],
    })!,
    /не принимает/,
  );
  const resourceWork = {
    ...work[0],
    recordID: "802",
    employee_id: null,
    resource_id: "401",
  };
  assert.equal(
    reschedulePreviewConflict({
      ...preview,
      resourceIds: ["401"],
      work: [...work, resourceWork],
    }),
    null,
  );
  assert.match(
    reschedulePreviewConflict({
      ...preview,
      resourceIds: ["401"],
      work: [...work, resourceWork],
      visits: [
        {
          ...record,
          recordID: "502",
          employee_id: "302",
          resource_id: "401",
          starts_at: target.startsAt,
          ends_at: target.endsAt,
        },
      ],
    })!,
    /занят/,
  );
});
test("full confirmed interval crosses midnight without a duration fallback", () => {
  const destination = rescheduleDestination(
    { date: "2026-10-01", time: "23:00", employeeId: "301" },
    context.timeZone,
    90,
  );
  assert.equal(destination.endsAt, "2026-10-01T21:30:00Z");
  assert.equal(
    reschedulePreviewConflict({
      ...preview,
      destination,
      work: [
        {
          ...work[0],
          starts_at: "2026-10-01T18:00:00Z",
          ends_at: "2026-10-02T01:00:00Z",
        },
      ],
    }),
    null,
  );
});
test("success clears durable intent only after exact receipt and actor-bound WF05", async () => {
  const local = storage();
  let call: unknown[] = [];
  const session = new CalendarRescheduleSession(
    context,
    local,
    async (...args) => {
      call = args;
      assert.equal(
        readIntent(local, rescheduleIntentScope(context))?.state,
        "unknown",
      );
      return receipt(args[1]);
    },
  );
  const result = await session.submit(target);
  assert.equal(result.kind, "saved");
  assert.equal(call[0], "WF-05");
  assert.equal(call[3], "71");
  assert.deepEqual(call[1], rescheduleRequest(context, target));
  assert.equal(readIntent(local, rescheduleIntentScope(context)), null);
});
test("UNKNOWN503 retry ignores new target and retains exact body, key and actor", async () => {
  const local = storage();
  const calls: {
    body: Record<string, unknown>;
    key: string;
    actor?: string;
  }[] = [];
  const session = new CalendarRescheduleSession(
    context,
    local,
    async (_code, body, key, actor) => {
      calls.push({ body, key, actor });
      if (calls.length === 1)
        throw new ApiError(503, "OUTCOME_UNKNOWN", "Unknown");
      return receipt(body);
    },
  );
  await session.submit(target);
  assert.equal(session.locked, true);
  const result = await session.submit(
    rescheduleDestination(
      { date: "2026-10-02", time: "14:00", employeeId: "302" },
      context.timeZone,
      90,
    ),
  );
  assert.equal(result.kind, "saved");
  assert.deepEqual(calls[0], calls[1]);
});
test("restored UNKNOWN stays bound to original branch, entity, actor and mode", () => {
  const local = storage();
  persistIntent(
    local,
    prepareIntent(
      rescheduleIntentScope(context),
      rescheduleRequest(context, target),
      null,
      "stored-key-001",
    ),
  );
  assert.equal(new CalendarRescheduleSession(context, local).locked, true);
  assert.throws(
    () =>
      new CalendarRescheduleSession(
        { ...context, record: { ...record, recordID: "502" } },
        local,
      ),
  );
  assert.throws(
    () =>
      new CalendarRescheduleSession(
        {
          ...context,
          branchId: "12",
          allowedBranchIds: ["12"],
          record: { ...record, branch_id: "12" },
        },
        local,
      ),
  );
  assert.equal(
    new CalendarRescheduleSession({ ...context, userId: "72" }, local).intent,
    null,
  );
  assert.throws(
    () => new CalendarRescheduleSession({ ...context, actions: [] }, local),
  );
});
test("known409 requires explicit reread then new confirmation/new key with latest revision", async () => {
  const local = storage();
  const calls: { request: Record<string, unknown>; key: string }[] = [];
  let reads = 0;
  const session = new CalendarRescheduleSession(
    context,
    local,
    async (_code, request, key) => {
      calls.push({ request, key });
      if (calls.length === 1)
        throw new ApiError(409, "REVISION_CONFLICT", "Changed");
      return receipt(request);
    },
    async (path) => {
      assert.match(path, /visits\/501\?networkId=1/);
      reads++;
      return { ...record, revision: 8 };
    },
  );
  const first = await session.submit(target);
  assert.equal(first.kind, "error");
  assert.equal(session.needsRefresh, true);
  assert.equal(session.locked, false);
  assert.equal((await session.submit(target)).kind, "ignored");
  assert.equal(calls.length, 1);
  assert.equal(reads, 0);
  await session.refresh();
  assert.equal(session.context.record.revision, 8);
  assert.equal(calls.length, 1);
  assert.equal((await session.submit(target)).kind, "saved");
  assert.equal(calls[1].request.expectedRevision, 8);
  assert.notEqual(calls[0].key, calls[1].key);
});
test("foreign late reread cannot attach another visit", async () => {
  const session = new CalendarRescheduleSession(
    context,
    storage(),
    undefined,
    async () => ({ ...record, recordID: "502" }),
  );
  await assert.rejects(session.refresh());
  assert.equal(session.context.record.recordID, "501");
});
test("scope invalidation during flight leaves unknown key and ignores late receipt", async () => {
  const local = storage();
  let resolve!: (outcome: ActionOutcome) => void;
  const session = new CalendarRescheduleSession(
    context,
    local,
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const promise = session.submit(target);
  assert.equal(session.pending, true);
  session.stop();
  resolve(receipt(rescheduleRequest(context, target)));
  assert.equal((await promise).kind, "ignored");
  assert.equal(
    readIntent(local, rescheduleIntentScope(context))?.state,
    "unknown",
  );
});
test("storage failure blocks execution; malformed receipt stays UNKNOWN", async () => {
  let calls = 0;
  const local = storage();
  const fail = {
    ...local,
    setItem: () => {
      throw new Error("quota");
    },
  };
  const session = new CalendarRescheduleSession(context, fail, async () => {
    calls++;
    return receipt(rescheduleRequest(context, target));
  });
  await session.submit(target);
  assert.equal(calls, 0);
  assert.equal(session.storageBroken, true);
  const mismatch = new CalendarRescheduleSession(context, local, async () => ({
    ok: true,
    workflow: "WF-05",
    result: { visit: { ...record, recordID: "502" } },
  }));
  await mismatch.submit(target);
  assert.equal(mismatch.intent?.state, "unknown");
  assert.equal(mismatch.locked, true);
});
test("unknown401 retains original request; known rejection permits new target/key", async () => {
  const local = storage();
  let calls = 0;
  const session = new CalendarRescheduleSession(context, local, async () => {
    calls++;
    throw new ApiError(calls === 1 ? 503 : 401, "UNAVAILABLE", "Blocked");
  });
  await session.submit(target);
  const original = structuredClone(session.intent);
  await session.submit(target);
  assert.deepEqual(session.intent, original);
  const rejected = new CalendarRescheduleSession(
    context,
    storage(),
    async () => {
      throw new ApiError(400, "SERVICE_NOT_OFFERED", "Unavailable");
    },
  );
  await rejected.submit(target);
  assert.equal(rejected.intent?.state, "rejected");
  assert.equal(rejected.locked, false);
});
test("items cursor checks prevent scope leakage, duplicates and truncated rows", async () => {
  const item: RecordData = {
    recordID: "901",
    module: "visit_items",
    network_id: "1",
    visit_id: "501",
    revision: 1,
    name_snapshot: "Демонстрационная услуга",
    resource_id: "401",
  };
  const page = (records: RecordData[]): CursorRecordPage => ({
    records,
    limit: 100,
    hasMore: false,
    nextCursor: null,
  });
  assert.deepEqual(
    await loadRescheduleItems("1", "501", async (path) => {
      assert.match(path, /visit_items/);
      return page([item]);
    }),
    [item],
  );
  await assert.rejects(
    loadRescheduleItems("1", "501", async () =>
      page([{ ...item, visit_id: "502" }]),
    ),
  );
  await assert.rejects(
    loadRescheduleItems("1", "501", async () => page([item, item])),
  );
});
test("compact card visibly contains staff and mode offers exact ghost and accessible slots", () => {
  const appointment = {
    id: "501",
    title: "Клиент Пример",
    subtitle: "Сотрудник Пример · 90 мин",
    startsAt: record.starts_at as string,
    endsAt: record.ends_at as string,
    employeeId: "301",
  };
  const card = renderToStaticMarkup(
    createElement(AppointmentCard, {
      appointment,
      timeZone: context.timeZone,
      density: "compact",
      onClick: () => {},
    }),
  );
  assert.match(card, /class="appointment-subtitle [^"]*" style="display:block/);
  const board = renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-10-01",
      view: "day",
      timeZone: context.timeZone,
      appointments: [appointment],
      resources: [],
      employees: [{ id: "301", name: "Сотрудник Пример" }],
      onAppointmentClick: () => {},
      reschedule: {
        locked: false,
        preview: {
          ...appointment,
          startsAt: target.startsAt,
          endsAt: target.endsAt,
        },
        onPreview: () => {},
        onSelect: () => {},
      },
    }),
  );
  assert.match(board, /data-calendar-reschedule-preview/);
  assert.match(board, /Перенести запись:/);
  assert.doesNotMatch(board, /Создать запись:/);
});
