import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import {
  assertPayrollRunStable,
  assertPayrollRunStart,
  projectPayrollFacts,
  quantityLabel,
} from "./finance-payroll-model";

const row = (
  recordID: string,
  values: Record<string, unknown>,
): RecordData => ({
  recordID,
  module: "test",
  revision: 1,
  ...values,
});

test("payroll view keeps saved salary distinct from service prices and approved hours", () => {
  const facts = projectPayrollFacts(
    "employee-1",
    [
      row("a1", {
        employee_id: "employee-1",
        hours: "7.5000",
        approved_by: "user-1",
      }),
      row("a2", { employee_id: "employee-1", hours: "2.0000" }),
    ],
    [
      row("d1", {
        employee_id: "employee-1",
        visit_item_id: "item-1",
        quantity: "1.0000",
      }),
    ],
    [row("item-1", { quantity: "1.0000", final_amount_minor: "10333" })],
    [
      row("p1", { employee_id: "employee-1", amount_minor: "2105" }),
      row("p2", { employee_id: "employee-1", amount_minor: "-5" }),
    ],
  );
  assert.equal(facts.serviceQuantity, 10000n);
  assert.equal(facts.serviceAmountMinor, 10333n);
  assert.equal(facts.approvedHours, 75000n);
  assert.equal(facts.salaryMinor, 2100n);
  assert.equal(facts.hasUnapprovedAttendance, true);
});

test("partial delivery cannot invent a proportional service price or daily salary", () => {
  const facts = projectPayrollFacts(
    "employee-1",
    [],
    [
      row("d1", {
        employee_id: "employee-1",
        visit_item_id: "item-1",
        quantity: "0.5000",
      }),
    ],
    [row("item-1", { quantity: "1.0000", final_amount_minor: "10001" })],
    null,
  );
  assert.equal(facts.serviceQuantity, 5000n);
  assert.equal(facts.serviceAmountMinor, null);
  assert.equal(facts.salaryMinor, null);
  assert.equal(facts.incompleteServiceAmount, true);
  assert.equal(quantityLabel(facts.serviceQuantity), "0,5");
});

test("a full reversal is negative and a complete matching reversal nets to zero", () => {
  const item = row("item-1", {
    quantity: "1.0000",
    final_amount_minor: "10001",
  });
  const original = row("d1", {
    employee_id: "employee-1",
    visit_item_id: "item-1",
    quantity: "1.0000",
  });
  const reversal = row("d2", {
    employee_id: "employee-1",
    visit_item_id: "item-1",
    quantity: "1.0000",
    reverses_id: "d1",
  });
  const reversed = projectPayrollFacts(
    "employee-1",
    null,
    [reversal],
    [item],
    null,
  );
  assert.equal(reversed.serviceQuantity, -10000n);
  assert.equal(reversed.serviceAmountMinor, -10001n);
  const netted = projectPayrollFacts(
    "employee-1",
    null,
    [original, reversal],
    [item],
    null,
  );
  assert.equal(netted.serviceQuantity, 0n);
  assert.equal(netted.serviceAmountMinor, 0n);
});

test("duplicate approved attendance for one branch day does not overstate hours", () => {
  const facts = projectPayrollFacts(
    "employee-1",
    [
      row("a1", {
        employee_id: "employee-1",
        branch_id: "b1",
        work_date: "2026-09-28",
        hours: "8.0000",
        approved_by: "u1",
      }),
      row("a2", {
        employee_id: "employee-1",
        branch_id: "b1",
        work_date: "2026-09-28",
        hours: "8.0000",
        approved_by: "u1",
      }),
    ],
    [],
    [],
    null,
  );
  assert.equal(facts.approvedHours, null);
  assert.equal(facts.hasDuplicateAttendance, true);
});

test("salary run must remain active through line read", () => {
  const period = row("period-1", {
    state: "calculated",
    active_run_id: "run-1",
  });
  const run = row("run-1", { period_id: "period-1", state: "succeeded" });
  assert.doesNotThrow(() => assertPayrollRunStart(period, run));
  assert.doesNotThrow(() => assertPayrollRunStable(period, { ...period }));
  assert.throws(
    () =>
      assertPayrollRunStable(period, {
        ...period,
        active_run_id: "run-2",
        revision: 2,
      }),
    /изменился/,
  );
  assert.throws(
    () =>
      assertPayrollRunStable(period, {
        ...period,
        state: "closed",
        revision: 2,
      }),
    /изменился/,
  );
  assert.throws(
    () => assertPayrollRunStart(period, { ...run, state: "failed" }),
    /не подтверждён/,
  );
});
