import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import type { JsonSchema, RecordData } from "@/lib/types";
import {
  assignedEmployees,
  buildIntervalRequest,
  confirmedInterval,
  intervalDraft,
  intervalScope,
  loadAssignments,
  requestDraft,
  validIntervalRequest,
} from "./model";

const schema = WORKFLOW_INPUT_SCHEMAS["WF-04"] as JsonSchema;
const context = { userId: "operator", networkId: "1", branchId: "10" };
const zone = "Europe/Volgograd";
const draft = {
  target: "employee" as const,
  employeeId: "20",
  resourceId: "",
  kind: "work",
  startsAt: "2026-09-28T00:00",
  endsAt: "2026-09-29T00:00",
  note: "Смена",
};
const row: RecordData = {
  recordID: "30",
  module: "work_intervals",
  revision: 2,
  network_id: "1",
  branch_id: "10",
  employee_id: "20",
  resource_id: null,
  kind: "work",
  starts_at: "2026-09-27T21:00:00Z",
  ends_at: "2026-09-28T21:00:00Z",
  note: "Смена",
};

test("all four kinds build canonical WF04 requests in the branch timezone", () => {
  for (const kind of ["work", "break", "absence", "maintenance"]) {
    const result = buildIntervalRequest(
      { ...draft, kind },
      context,
      zone,
      schema,
    );
    assert.deepEqual(result.errors, {});
    assert.equal(result.request.kind, kind);
    assert.equal(result.request.startsAt, row.starts_at);
    assert.equal(result.request.endsAt, row.ends_at);
    assert.equal(result.request.mode, "work_interval");
    assert.equal(result.request.resourceId, undefined);
  }
});
test("resource creation sends only resource owner", () => {
  const result = buildIntervalRequest(
    { ...draft, target: "resource", resourceId: "40" },
    context,
    zone,
    schema,
  );
  assert.deepEqual(result.errors, {});
  assert.equal(result.request.employeeId, undefined);
  assert.equal(result.request.resourceId, "40");
});
test("calendar employee schedule accepts only employee work and keeps a separate intent", () => {
  const employeeWork = { ...context, employeeWork: true };
  const result = buildIntervalRequest(draft, employeeWork, zone, schema);
  assert.deepEqual(result.errors, {});
  assert.equal(
    validIntervalRequest(result.request, employeeWork, schema),
    true,
  );
  assert.notDeepEqual(intervalScope(employeeWork), intervalScope(context));
  for (const candidate of [
    { ...draft, kind: "break" },
    { ...draft, target: "resource" as const, resourceId: "40" },
    { ...draft, employeeId: "" },
  ]) {
    const invalid = buildIntervalRequest(candidate, employeeWork, zone, schema);
    assert.ok(Object.keys(invalid.errors).length > 0);
  }
});
test("editing is prefilled and fixes branch, owner and expected revision", () => {
  const initial = intervalDraft(row, zone);
  assert.equal(initial.startsAt, "2026-09-28T00:00:00");
  assert.equal(initial.endsAt, "2026-09-29T00:00:00");
  const result = buildIntervalRequest(
    {
      ...initial,
      target: "resource",
      employeeId: "999",
      resourceId: "40",
      note: "Обновлено",
    },
    { ...context, record: row },
    zone,
    schema,
  );
  assert.deepEqual(result.errors, {});
  assert.equal(result.request.employeeId, "20");
  assert.equal(result.request.resourceId, undefined);
  assert.equal(result.request.branchId, "10");
  assert.equal(result.request.expectedRevision, 2);
  assert.equal(result.request.intervalId, "30");
  assert.equal(requestDraft(result.request, zone).note, "Обновлено");
});
test("invalid dates, reversed interval and daylight saving ambiguity fail before a command", () => {
  assert.ok(
    Object.keys(
      buildIntervalRequest(
        { ...draft, startsAt: "broken" },
        context,
        zone,
        schema,
      ).errors,
    ).length,
  );
  assert.ok(
    buildIntervalRequest(
      { ...draft, endsAt: draft.startsAt },
      context,
      zone,
      schema,
    ).errors.endsAt,
  );
  assert.ok(
    buildIntervalRequest(
      { ...draft, startsAt: "2026-10-25T02:30", endsAt: "2026-10-25T04:00" },
      context,
      "Europe/Berlin",
      schema,
    ).errors.startsAt,
  );
});
test("saved requests cannot be moved to another branch, entity or target", () => {
  const request = buildIntervalRequest(
    draft,
    { ...context, record: row },
    zone,
    schema,
  ).request;
  assert.equal(
    validIntervalRequest(request, { ...context, record: row }, schema),
    true,
  );
  for (const change of [
    { branchId: "11" },
    { networkId: "2" },
    { employeeId: "21" },
    { intervalId: "31" },
    { expectedRevision: undefined },
    { recurrence: "weekly" },
  ])
    assert.equal(
      validIntervalRequest(
        { ...request, ...change },
        { ...context, record: row },
        schema,
      ),
      false,
    );
  assert.equal(validIntervalRequest(request, context, schema), false);
  assert.notDeepEqual(
    intervalScope(context),
    intervalScope({ ...context, userId: "other" }),
  );
  assert.notDeepEqual(
    intervalScope(context),
    intervalScope({ ...context, branchId: "11" }),
  );
});
test("confirmation checks entity, revision and all submitted values", () => {
  const request = buildIntervalRequest(
    draft,
    { ...context, record: row },
    zone,
    schema,
  ).request;
  const record = { ...row, revision: 3 };
  const outcome = { ok: true, workflow: "WF-04", result: { interval: record } };
  assert.deepEqual(confirmedInterval(outcome, request), record);
  for (const change of [
    { recordID: "31" },
    { revision: 2 },
    { branch_id: "11" },
    { employee_id: "21" },
    { starts_at: "2026-09-28T00:00:00Z" },
    { note: "Другая заметка" },
  ])
    assert.equal(
      confirmedInterval(
        { ...outcome, result: { interval: { ...record, ...change } } },
        request,
      ),
      null,
    );
});
const assignment = (id: string, overrides = {}): RecordData => ({
  recordID: id,
  module: "employee_branches",
  revision: 1,
  network_id: "1",
  branch_id: "10",
  employee_id: id,
  active: true,
  valid_from: "2026-09-28",
  valid_to: "2026-09-28",
  can_receive_visits: false,
  ...overrides,
});
test("employee selection honors full local dates and exclusive midnight without a receiving-clients restriction", () => {
  const rows = [
    assignment("20"),
    assignment("21", { active: false }),
    assignment("22", { branch_id: "11" }),
    assignment("23", { valid_from: "2026-09-29" }),
  ];
  assert.deepEqual(
    assignedEmployees(rows, "10", draft.startsAt, draft.endsAt, zone),
    ["20"],
  );
  assert.deepEqual(
    assignedEmployees(rows, "10", draft.startsAt, "2026-09-29T00:01", zone),
    [],
  );
  assert.deepEqual(assignedEmployees(rows, "10", "", draft.endsAt, zone), []);
});
test("assignment loading follows all cursor pages", async () => {
  const paths: string[] = [];
  const rows = Array.from({ length: 100 }, (_, index) =>
    assignment(String(index + 1)),
  );
  const result = await loadAssignments("1", "10", async (path) => {
    paths.push(path);
    return paths.length === 1
      ? { records: rows, limit: 100, hasMore: true, nextCursor: "next" }
      : {
          records: [assignment("101")],
          limit: 100,
          hasMore: false,
          nextCursor: null,
        };
  });
  assert.equal(result.length, 101);
  assert.match(paths[1], /cursor=next/);
  assert.match(paths[0], /filter.branch_id=10/);
  assert.match(paths[0], /filter.active=true/);
});

test("correction employee choices can read historical branch assignments without weakening the default active filter", async () => {
  const rows = await loadAssignments(
    "1",
    "10",
    async (path) => {
      const query = new URL(path, "http://localhost").searchParams;
      assert.equal(query.has("filter.active"), false);
      assert.equal(query.get("filter.branch_id"), "10");
      return {
        records: [
          {
            recordID: "1",
            module: "employee_branches",
            revision: 1,
            network_id: "1",
            branch_id: "10",
            employee_id: "20",
            active: false,
          },
        ],
        limit: 100,
        hasMore: false,
        nextCursor: null,
      };
    },
    { includeInactive: true },
  );
  assert.equal(rows[0].active, false);
});
test("assignment errors and cross-branch responses never become partial choices", async () => {
  let call = 0;
  await assert.rejects(
    loadAssignments("1", "10", async () => {
      if (call++) throw new Error("offline");
      return {
        records: Array.from({ length: 100 }, (_, index) =>
          assignment(String(index + 1)),
        ),
        limit: 100,
        hasMore: true,
        nextCursor: "next",
      };
    }),
    /offline/,
  );
  await assert.rejects(
    loadAssignments("1", "10", async () => ({
      records: [assignment("20", { branch_id: "11" })],
      limit: 100,
      hasMore: false,
      nextCursor: null,
    })),
    /Список назначений/,
  );
});
