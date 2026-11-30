import test from "node:test";
import assert from "node:assert/strict";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  calendarVisitsScope,
  loadCalendarVisits,
  type CalendarVisitsRequest,
} from "./calendar-visits-loader";

const request: CalendarVisitsRequest = {
  userId: "10",
  networkId: "20",
  branchId: "30",
  employeeId: "40",
  resourceId: "50",
  from: "2026-09-27T21:00:00Z",
  to: "2026-09-28T21:00:00Z",
  timeZone: "Europe/Moscow",
  actorBranches: ["30", "31"],
  actorRoles: ["manager"],
  actorEmployeeId: "40",
  actorSuperuser: false,
  readableModules: ["visits", "clients"],
};
const row = (id: number, revision = 1): RecordData => ({
  recordID: String(id),
  module: "visits",
  network_id: "20",
  branch_id: "30",
  employee_id: "40",
  resource_id: "50",
  starts_at: "2026-09-28T10:00:00Z",
  ends_at: "2026-09-28T11:00:00Z",
  revision,
});
const page = (
  records: RecordData[],
  nextCursor: string | null = null,
): CursorRecordPage => ({
  records,
  limit: 500,
  hasMore: nextCursor !== null,
  nextCursor,
});
const firstPage = Array.from({ length: 500 }, (_, index) => row(index + 1));

function query(path: string) {
  return new URL(path, "http://localhost").searchParams;
}

test("calendar reads every cursor page beyond 500 with identical context and stable ties", async () => {
  const paths: string[] = [];
  const result = await loadCalendarVisits(request, async (path) => {
    paths.push(path);
    const cursor = query(path).get("cursor");
    if (cursor === "after1000") return page([row(1001)]);
    if (cursor === "after500")
      return page(
        Array.from({ length: 500 }, (_, index) => row(index + 501)),
        "after1000",
      );
    return page(firstPage, "after500");
  });
  assert.equal(result.scope, calendarVisitsScope(request));
  assert.equal(result.records.length, 1001);
  assert.equal(
    new Set(result.records.map((record) => record.recordID)).size,
    1001,
  );
  assert.equal(paths.length, 6);
  for (const path of paths) {
    const params = query(path);
    assert.equal(
      new URL(path, "http://localhost").pathname,
      "/v1/records/visits",
    );
    assert.equal(params.get("networkId"), request.networkId);
    assert.equal(params.get("filter.branch_id"), request.branchId);
    assert.equal(params.get("filter.employee_id"), request.employeeId);
    assert.equal(params.get("filter.resource_id"), request.resourceId);
    assert.equal(params.get("from.calendar_end"), request.from);
    assert.equal(params.has("from.ends_at"), false);
    assert.equal(params.get("to.starts_at"), request.to);
    assert.equal(params.get("pagination"), "cursor");
    assert.equal(params.get("limit"), "500");
    assert.equal(params.get("sort"), "starts_at");
    assert.equal(params.get("direction"), "asc");
    assert.equal(params.has("offset"), false);
  }
});

test("an empty calendar returns a complete empty period", async () => {
  let calls = 0;
  const result = await loadCalendarVisits(request, async () => {
    calls += 1;
    return page([]);
  });
  assert.deepEqual(result.records, []);
  assert.equal(calls, 1);
});

test("nullable visits are included only when their start is inside the period", async () => {
  const unfiltered = { ...request, employeeId: "", resourceId: "" };
  const unknown = {
    ...row(1),
    employee_id: null,
    client_id: null,
    ends_at: null,
    duration_minutes: null,
  };
  const result = await loadCalendarVisits(unfiltered, async () =>
    page([unknown]),
  );
  assert.deepEqual(result.records, [unknown]);
  for (const starts_at of ["2026-09-27T20:59:59Z", request.to])
    await assert.rejects(
      loadCalendarVisits(unfiltered, async () =>
        page([{ ...unknown, starts_at }]),
      ),
      /вне выбранной области/,
    );
  await assert.rejects(
    loadCalendarVisits(request, async () => page([unknown])),
    /вне выбранной области/,
  );
});

test("a visit moved before a page boundary is recovered before publishing the period", async () => {
  let calls = 0;
  const result = await loadCalendarVisits(request, async () => {
    const index = calls++;
    if (index % 2 === 0) return page(firstPage, "after500");
    return page(index === 1 ? [row(502)] : [row(501), row(502)]);
  });
  assert.equal(calls, 6);
  assert.deepEqual(
    result.records.slice(-2).map((record) => record.recordID),
    ["501", "502"],
  );
});

test("revisions changing on every scan fail instead of publishing an unstable period", async () => {
  let calls = 0;
  let scans = 0;
  await assert.rejects(
    loadCalendarVisits(request, async (path) => {
      calls += 1;
      if (!query(path).has("cursor")) {
        scans += 1;
        return page(
          firstPage.map((record) => ({ ...record, revision: scans })),
          "next",
        );
      }
      return page([row(501, scans)]);
    }),
    /Состав визитов меняется/,
  );
  assert.equal(scans, 4);
  assert.equal(calls, 8);
});

test("an error in a later page rejects the whole read and the next read starts fresh", async () => {
  let calls = 0;
  await assert.rejects(
    loadCalendarVisits(request, async () => {
      calls += 1;
      if (calls === 1) return page(firstPage, "after500");
      throw new Error("connection lost");
    }),
    /connection lost/,
  );
  assert.equal(calls, 2);
  const recovered = await loadCalendarVisits(request, async () =>
    page([row(700)]),
  );
  assert.deepEqual(
    recovered.records.map((record) => record.recordID),
    ["700"],
  );
});

test("cursor cycles, duplicate rows and malformed tail pages fail without a partial success", async () => {
  const tails = [
    page(
      Array.from({ length: 500 }, (_, index) => row(index + 501)),
      "repeat",
    ),
    page([row(500), row(501)]),
    { ...page([row(501)]), hasMore: true, nextCursor: null },
    { ...page([row(501)]), limit: 25 },
  ];
  for (const tail of tails) {
    let calls = 0;
    await assert.rejects(
      loadCalendarVisits(request, async () =>
        ++calls === 1 ? page(firstPage, "repeat") : tail,
      ),
    );
    assert.equal(calls, 2);
  }
});

test("the loader rejects records outside the selected entity, network, branch, employee, resource or range", async () => {
  for (const change of [
    { module: "leads" },
    { network_id: "21" },
    { branch_id: "31" },
    { employee_id: "41" },
    { resource_id: "51" },
    { ends_at: "2026-09-27T20:59:59Z", starts_at: "2026-09-27T20:00:00Z" },
    { starts_at: request.to, ends_at: "2026-09-28T22:00:00Z" },
    { ends_at: "invalid" },
    { ends_at: "2026-09-28T10:00:00Z" },
    { recordID: "invalid" },
    { revision: Number.NaN },
  ]) {
    await assert.rejects(
      loadCalendarVisits(request, async () => page([{ ...row(1), ...change }])),
      /вне выбранной области/,
    );
  }
  const unfiltered = { ...request, employeeId: "", resourceId: "" };
  const result = await loadCalendarVisits(unfiltered, async (path) => {
    assert.equal(query(path).has("filter.employee_id"), false);
    assert.equal(query(path).has("filter.resource_id"), false);
    return page([{ ...row(1), employee_id: "41", resource_id: "51" }]);
  });
  assert.equal(result.records.length, 1);
});

test("the same overlap boundaries as the server include visits ending exactly at range start", async () => {
  const result = await loadCalendarVisits(request, async () =>
    page([
      {
        ...row(1),
        starts_at: "2026-09-27T20:00:00Z",
        ends_at: request.from,
      },
    ]),
  );
  assert.equal(result.records.length, 1);
});

test("a late complete response remains bound to its original context", async () => {
  let release!: (value: CursorRecordPage) => void;
  let calls = 0;
  const oldRead = loadCalendarVisits(request, async () => {
    calls += 1;
    if (calls === 1)
      return new Promise<CursorRecordPage>((resolve) => {
        release = resolve;
      });
    return page([row(1)]);
  });
  const next = { ...request, branchId: "31" };
  const newResult = await loadCalendarVisits(next, async () =>
    page([{ ...row(2), branch_id: "31" }]),
  );
  release(page([row(1)]));
  const oldResult = await oldRead;
  assert.equal(newResult.scope, calendarVisitsScope(next));
  assert.notEqual(oldResult.scope, calendarVisitsScope(next));
  assert.deepEqual(
    newResult.records.map((record) => record.recordID),
    ["2"],
  );
});

test("every context or access change invalidates the scope used by the calendar", () => {
  const scope = calendarVisitsScope(request);
  for (const changed of [
    { userId: "11" },
    { networkId: "21" },
    { branchId: "31" },
    { employeeId: "41" },
    { resourceId: "51" },
    { from: "2026-09-27T20:00:00Z" },
    { to: "2026-09-28T22:00:00Z" },
    { timeZone: "UTC" },
    { actorRoles: ["finance"] },
    { actorBranches: ["31"] },
    { actorEmployeeId: "41" },
    { actorSuperuser: true },
    { readableModules: ["clients"] },
  ])
    assert.notEqual(calendarVisitsScope({ ...request, ...changed }), scope);
  assert.equal(
    calendarVisitsScope({ ...request, actorBranches: ["31", "30"] }),
    scope,
  );
});

test("invalid contexts fail before requesting any page", async () => {
  for (const changed of [
    { userId: "" },
    { networkId: "" },
    { branchId: "" },
    { from: "invalid" },
    { to: request.from },
  ]) {
    await assert.rejects(
      loadCalendarVisits({ ...request, ...changed }, async () => {
        assert.fail("invalid context must not reach the API");
      }),
      /Некорректная область/,
    );
  }
});
