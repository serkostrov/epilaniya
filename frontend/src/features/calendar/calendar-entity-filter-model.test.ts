import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import {
  calendarArchiveWithoutLinkedEmployee,
  calendarEmployeeFilterOptions,
  calendarHasIncompleteVisitOnDay,
  calendarIncompleteVisitBlocksSlot,
  calendarLegacyEmployeeFilterOptions,
  calendarResourceFilterOptions,
  calendarSlotInsideWork,
  calendarWorkingEmployeeIds,
  filterCalendarLegacyVisits,
} from "./calendar-entity-filter-model";

const row = (
  module: string,
  recordID: string,
  values: Record<string, unknown>,
): RecordData => ({
  module,
  recordID,
  revision: 1,
  network_id: "1",
  ...values,
});

test("working columns require a shift in the selected branch and day", () => {
  const intervals = [
    row("work_intervals", "1", {
      branch_id: "10",
      employee_id: "1",
      kind: "work",
      starts_at: "2026-09-29T13:00:00.000Z",
      ends_at: "2026-09-29T17:50:00.000Z",
    }),
    row("work_intervals", "2", {
      branch_id: "11",
      employee_id: "2",
      kind: "work",
      starts_at: "2026-09-29T10:00:00.000Z",
      ends_at: "2026-09-29T19:00:00.000Z",
    }),
  ];
  assert.deepEqual(
    [
      ...calendarWorkingEmployeeIds(
        intervals,
        "1",
        "10",
        "2026-09-28T21:00:00.000Z",
        "2026-09-29T21:00:00.000Z",
      ),
    ],
    ["1"],
  );
  assert.deepEqual(
    [
      ...calendarWorkingEmployeeIds(
        intervals,
        "1",
        "10",
        "2026-09-29T21:00:00.000Z",
        "2026-09-30T21:00:00.000Z",
      ),
    ],
    [],
  );
});

test("slot plus requires work and disappears during a break", () => {
  const intervals = [
    row("work_intervals", "1", {
      branch_id: "10",
      employee_id: "1",
      kind: "work",
      starts_at: "2026-09-29T13:00:00.000Z",
      ends_at: "2026-09-29T17:50:00.000Z",
    }),
    row("work_intervals", "2", {
      branch_id: "10",
      employee_id: "1",
      kind: "break",
      starts_at: "2026-09-29T15:00:00.000Z",
      ends_at: "2026-09-29T15:30:00.000Z",
    }),
  ];
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "1", "2026-09-29T12:59:00Z"),
    false,
  );
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "1", "2026-09-29T13:00:00Z"),
    true,
  );
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "1", "2026-09-29T15:00:00Z"),
    false,
  );
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "1", "2026-09-29T15:30:00Z"),
    true,
  );
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "1", "2026-09-29T17:50:00Z"),
    false,
  );
  assert.equal(
    calendarSlotInsideWork(intervals, "1", "10", "2", "2026-09-29T14:00:00Z"),
    false,
  );
});

test("an incomplete occupying visit blocks its local day", () => {
  const visits = [
    row("visits", "1", {
      branch_id: "10",
      employee_id: null,
      ends_at: null,
      starts_at: "2026-09-29T13:00:00.000Z",
      state_id: "1",
    }),
  ];
  const occupying = [row("lifecycle_states", "1", { occupies_slot: "true" })];
  assert.equal(
    calendarHasIncompleteVisitOnDay(
      visits,
      occupying,
      "10",
      "2026-09-29",
      "Europe/Volgograd",
    ),
    true,
  );
  assert.equal(
    calendarHasIncompleteVisitOnDay(
      visits,
      occupying,
      "10",
      "2026-09-30",
      "Europe/Volgograd",
    ),
    false,
  );
  assert.equal(
    calendarHasIncompleteVisitOnDay(
      visits,
      [row("lifecycle_states", "1", { occupies_slot: false })],
      "10",
      "2026-09-29",
      "Europe/Volgograd",
    ),
    false,
  );
});

test("quick add checks incomplete visits for the selected employee and time", () => {
  const occupying = [row("lifecycle_states", "1", { occupies_slot: "true" })];
  const anotherMaster = row("visits", "1", {
    branch_id: "10",
    employee_id: "2",
    starts_at: "2026-09-29T13:00:00.000Z",
    ends_at: null,
    state_id: "1",
  });
  assert.equal(
    calendarIncompleteVisitBlocksSlot(
      [anotherMaster], occupying, "10", "1",
      "2026-09-29T14:00:00.000Z", "Europe/Volgograd",
    ),
    false,
  );
  assert.equal(
    calendarIncompleteVisitBlocksSlot(
      [anotherMaster], occupying, "10", "2",
      "2026-09-29T14:00:00.000Z", "Europe/Volgograd",
    ),
    true,
  );
  const unassigned = row("visits", "3", {
    branch_id: "10",
    employee_id: null,
    starts_at: "2026-09-29T13:00:00.000Z",
    ends_at: "2026-09-29T14:00:00.000Z",
    state_id: "1",
  });
  assert.equal(
    calendarIncompleteVisitBlocksSlot(
      [unassigned], occupying, "10", "1",
      "2026-09-29T12:45:00.000Z", "Europe/Volgograd",
    ),
    false,
  );
  assert.equal(
    calendarIncompleteVisitBlocksSlot(
      [unassigned], occupying, "10", "1",
      "2026-09-29T13:30:00.000Z", "Europe/Volgograd",
    ),
    false,
  );
});

test("employee choices include only active staff assigned to the selected branch and period", () => {
  const employees = [
    row("employees", "1", {
      full_name: "Анна",
      status: "active",
      position_id: "5",
    }),
    row("employees", "2", { full_name: "Борис", status: "active" }),
    row("employees", "3", { full_name: "Вера", status: "inactive" }),
    row("employees", "4", { full_name: "Галина", status: "active" }),
    row("employees", "5", {
      full_name: "Дина",
      status: "active",
      network_id: "2",
    }),
    row("employees", "6", { full_name: "Елена", status: "active" }),
  ];
  const assignments = [
    row("employee_branches", "11", {
      employee_id: "1",
      branch_id: "10",
      active: true,
      valid_from: "2026-09-29",
      can_receive_visits: true,
    }),
    row("employee_branches", "12", {
      employee_id: "2",
      branch_id: "11",
      active: true,
      valid_from: "2020-01-01",
      can_receive_visits: true,
    }),
    row("employee_branches", "13", {
      employee_id: "3",
      branch_id: "10",
      active: true,
      valid_from: "2020-01-01",
      can_receive_visits: true,
    }),
    row("employee_branches", "14", {
      employee_id: "4",
      branch_id: "10",
      active: false,
      valid_from: "2020-01-01",
      can_receive_visits: true,
    }),
    row("employee_branches", "15", {
      employee_id: "5",
      branch_id: "10",
      active: true,
      valid_from: "2020-01-01",
      network_id: "2",
      can_receive_visits: true,
    }),
    row("employee_branches", "16", {
      employee_id: "6",
      branch_id: "10",
      active: true,
      valid_from: "2020-01-01",
      can_receive_visits: false,
    }),
  ];
  const options = calendarEmployeeFilterOptions({
    networkId: "1",
    branchId: "10",
    fromDay: "2026-09-28",
    toDay: "2026-10-04",
    employees,
    assignments,
    positions: [row("positions", "5", { name: "Косметолог" })],
  });
  assert.deepEqual(options, [
    { id: "1", name: "Анна", groupId: "5", groupName: "Косметолог" },
  ]);
  assert.deepEqual(
    calendarEmployeeFilterOptions({
      networkId: "1",
      branchId: "10",
      fromDay: "2026-09-28",
      toDay: "2026-09-28",
      employees,
      assignments,
      positions: [],
    }),
    [],
  );
});

test("employee choices include staff linked to visible visits without a current booking assignment", () => {
  const options = calendarEmployeeFilterOptions({
    networkId: "1",
    branchId: "10",
    fromDay: "2026-09-28",
    toDay: "2026-09-28",
    employees: [
      row("employees", "1", { full_name: "Анна", status: "active" }),
      row("employees", "2", { full_name: "Борис", status: "inactive" }),
      row("employees", "3", { full_name: "Вера", status: "active" }),
    ],
    assignments: [],
    positions: [],
    visits: [
      row("visits", "101", { branch_id: "10", employee_id: "1" }),
      row("visits", "102", { branch_id: "10", employee_id: "2" }),
      row("visits", "103", {
        branch_id: "10",
        employee_id: "4",
        employee_name_snapshot: "Галина",
      }),
      row("visits", "104", { branch_id: "11", employee_id: "3" }),
      row("visits", "105", {
        branch_id: "10",
        network_id: "2",
        employee_id: "3",
      }),
      row("visits", "106", { branch_id: "10", employee_id: null }),
    ],
  });
  assert.deepEqual(options, [
    { id: "1", name: "Анна", groupId: "", groupName: "Без должности" },
    { id: "2", name: "Борис", groupId: "", groupName: "Без должности" },
    { id: "4", name: "Галина", groupId: "visits", groupName: "Из записей" },
  ]);
});

test("resources are restricted to active records of the selected branch", () => {
  const options = calendarResourceFilterOptions({
    networkId: "1",
    branchId: "10",
    resources: [
      row("resources", "1", {
        name: "Аппарат А",
        branch_id: "10",
        type_id: "7",
        active: true,
      }),
      row("resources", "2", {
        name: "Аппарат Б",
        branch_id: "11",
        type_id: "7",
        active: true,
      }),
      row("resources", "3", {
        name: "Аппарат В",
        branch_id: "10",
        type_id: "7",
        active: false,
      }),
      row("resources", "4", {
        name: "Аппарат Г",
        branch_id: "10",
        type_id: "7",
        active: true,
        network_id: "2",
      }),
    ],
    types: [row("resource_types", "7", { name: "Лазерный аппарат" })],
  });
  assert.deepEqual(options, [
    { id: "1", name: "Аппарат А", groupId: "7", groupName: "Лазерный аппарат" },
  ]);
});

test("imported schedule names appear as staff choices and filter corrected archive records", () => {
  const archive = [
    row("legacy_visits", "101", {
      employee_name: " Анна ",
      effective_employee_name: "Анна",
    }),
    row("legacy_visits", "102", {
      employee_name: "Борис",
      effective_employee_name: "Анна",
    }),
    row("legacy_visits", "103", { employee_name: "Борис" }),
    row("legacy_visits", "104", { employee_name: "" }),
  ];
  assert.deepEqual(calendarLegacyEmployeeFilterOptions(archive), [
    {
      id: "legacy:Анна",
      name: "Анна",
      groupId: "legacy",
      groupName: "Из записей YCLIENTS",
    },
    {
      id: "legacy:Борис",
      name: "Борис",
      groupId: "legacy",
      groupName: "Из записей YCLIENTS",
    },
  ]);
  assert.deepEqual(
    filterCalendarLegacyVisits(archive, "Анна").map(
      (record) => record.recordID,
    ),
    ["101", "102"],
  );
});

test("linked source visits use the visible employee column once", () => {
  const archive = [
    row("legacy_visits", "101", { employee_name: "Алина Кузьмина" }),
    row("legacy_visits", "102", { employee_name: "Другой мастер" }),
    row("legacy_visits", "103", { employee_name: "Без связи" }),
  ];
  const visits = [
    row("visits", "201", { source_legacy_visit_id: "101", employee_id: "1" }),
    row("visits", "202", { source_legacy_visit_id: "102", employee_id: null }),
  ];
  assert.deepEqual(
    calendarArchiveWithoutLinkedEmployee(archive, visits, new Set(["1"])).map(
      (record) => record.recordID,
    ),
    ["102", "103"],
  );
  assert.deepEqual(
    calendarArchiveWithoutLinkedEmployee(archive, visits, new Set()).map(
      (record) => record.recordID,
    ),
    ["101", "102", "103"],
  );
});
