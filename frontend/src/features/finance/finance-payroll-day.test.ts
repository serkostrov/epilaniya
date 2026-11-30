import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "@/lib/types";
import { dayPayrollSelection } from "./finance-payroll-day";

const period = (
  id: string,
  from: string,
  to: string,
  state = "open",
): RecordData => ({
  recordID: id,
  module: "payroll_periods",
  revision: 1,
  period_from: from,
  period_to: to,
  state,
});

test("a daily calculation uses a single day and the selected scope", () => {
  const selected = dayPayrollSelection(
    [],
    "2026-09-28",
    "branch-1",
    "position-1",
    "all",
    ["employee-1", "employee-2"],
  );
  assert.deepEqual(selected.request, {
    mode: "calculate",
    periodFrom: "2026-09-28",
    periodTo: "2026-09-28",
    branchIds: ["branch-1"],
    employeeIds: ["employee-1", "employee-2"],
  });
  assert.deepEqual(
    dayPayrollSelection([], "2026-09-28", "", "all", "employee-2", [
      "employee-1",
      "employee-2",
    ]).request,
    {
      mode: "calculate",
      periodFrom: "2026-09-28",
      periodTo: "2026-09-28",
      employeeIds: ["employee-2"],
    },
  );
});

test("an existing open day is reused and a calculated day is read-only here", () => {
  const open = period("period-1", "2026-09-28", "2026-09-28");
  const calculated = period(
    "period-1",
    "2026-09-28",
    "2026-09-28",
    "calculated",
  );
  assert.deepEqual(
    dayPayrollSelection([open], "2026-09-28", "", "all", "all", ["employee-1"])
      .request,
    { mode: "calculate", periodId: "period-1" },
  );
  const existing = dayPayrollSelection(
    [calculated],
    "2026-09-28",
    "",
    "all",
    "all",
    ["employee-1"],
  );
  assert.equal(existing.dailyPeriod?.recordID, "period-1");
  assert.equal(existing.request, null);
});

test("overlaps, stale selections and unavailable periods never create a new run", () => {
  const longer = period("period-2", "2026-09-01", "2026-09-30");
  const overlapping = dayPayrollSelection(
    [longer],
    "2026-09-28",
    "",
    "all",
    "all",
    ["employee-1"],
  );
  assert.equal(overlapping.overlappingPeriod?.recordID, "period-2");
  assert.equal(overlapping.request, null);
  assert.equal(
    dayPayrollSelection(
      [period("day", "2026-09-28", "2026-09-28"), longer],
      "2026-09-28",
      "",
      "all",
      "all",
      ["employee-1"],
    ).request,
    null,
  );
  assert.equal(
    dayPayrollSelection(undefined, "2026-09-28", "", "all", "all", [
      "employee-1",
    ]).request,
    null,
  );
  assert.equal(
    dayPayrollSelection([], "2026-09-28", "", "position-1", "all", []).request,
    null,
  );
  assert.equal(
    dayPayrollSelection([], "2026-09-28", "", "all", "employee-2", [
      "employee-1",
    ]).request,
    null,
  );
});
