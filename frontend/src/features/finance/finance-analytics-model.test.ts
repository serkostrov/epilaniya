import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import {
  scaled,
  scaledLabel,
  summarizeEmployees,
  summarizePositions,
} from "./finance-analytics-model";

const row = (
  recordID: string,
  values: Record<string, unknown>,
): RecordData => ({
  recordID,
  module: "test",
  revision: 1,
  ...values,
});

test("employee summary respects local dates, reversals, approved attendance and posted sales", () => {
  const [result] = summarizeEmployees({
    employees: [row("7", { full_name: "Мастер" })],
    deliveries: [
      row("1", {
        employee_id: "7",
        branch_id: "2",
        quantity: "2.25",
        occurred_at: "2026-09-27T21:30:00Z",
      }),
      row("2", {
        employee_id: "7",
        branch_id: "2",
        quantity: "1",
        occurred_at: "2026-09-28T10:00:00Z",
        reverses_id: "1",
      }),
      row("3", {
        employee_id: "7",
        branch_id: "2",
        quantity: "8",
        occurred_at: "2026-09-28T21:30:00Z",
      }),
    ],
    attendance: [
      row("4", {
        employee_id: "7",
        branch_id: "2",
        work_date: "2026-09-28",
        hours: "7.5",
        approved_by: "10",
      }),
      row("5", {
        employee_id: "7",
        branch_id: "2",
        work_date: "2026-09-28",
        hours: "4",
        approved_by: null,
      }),
    ],
    sales: [
      row("6", {
        seller_id: "7",
        branch_id: "2",
        sold_at: "2026-09-28T12:00:00Z",
        state: "posted",
        total_minor: "123456789012345",
      }),
      row("7", {
        seller_id: "7",
        branch_id: "2",
        sold_at: "2026-09-28T12:00:00Z",
        state: "draft",
        total_minor: "999999",
      }),
    ],
    payrollLines: [
      row("8", { employee_id: "7", branch_id: "2", amount_minor: "12345" }),
    ],
    from: "2026-09-28",
    to: "2026-09-28",
    branchId: "2",
    branchZones: new Map([["2", "Europe/Moscow"]]),
  });
  assert.equal(result.services, 12_500n);
  assert.equal(result.approvedHours, 75_000n);
  assert.equal(result.salesMinor, 123456789012345n);
  assert.equal(result.salaryMinor, 12345n);
});

test("unavailable sources and absent approved tabulation remain unknown, not zero", () => {
  const [result] = summarizeEmployees({
    employees: [row("7", { full_name: "Мастер" })],
    attendance: [
      row("1", {
        employee_id: "7",
        branch_id: "2",
        work_date: "2026-09-28",
        hours: "8",
      }),
    ],
    from: "2026-09-28",
    to: "2026-09-28",
    branchId: "2",
    branchZones: new Map([["2", "Europe/Moscow"]]),
  });
  assert.equal(result.services, null);
  assert.equal(result.approvedHours, null);
  assert.equal(result.salesMinor, null);
  assert.equal(result.salaryMinor, null);
});

test("duplicate approved attendance cannot inflate worked hours", () => {
  const source = {
    employees: [row("7", { full_name: "Мастер" })],
    attendance: [
      row("1", {
        employee_id: "7",
        branch_id: "2",
        work_date: "2026-09-28",
        hours: "8",
        approved_by: "10",
      }),
      row("2", {
        employee_id: "7",
        branch_id: "2",
        work_date: "2026-09-28",
        hours: "8",
        approved_by: "11",
      }),
    ],
    from: "2026-09-28",
    to: "2026-09-28",
    branchId: "2",
    branchZones: new Map([["2", "Europe/Moscow"]]),
  };
  assert.throws(
    () => summarizeEmployees(source),
    /повторные утверждённые табели/,
  );
});

test("fixed-decimal quantities keep four places without floating-point rounding", () => {
  assert.equal(scaled("0.0001"), 1n);
  assert.equal(scaledLabel(-12345n), "−1,2345");
  assert.throws(() => scaled("0.00001"), /количество/);
});

test("position summary keeps an incomplete attendance total unknown", () => {
  const [position] = summarizePositions([
    {
      employee: row("1", { position_id: "9" }),
      services: 10_000n,
      approvedHours: 80_000n,
      salesMinor: 100n,
      salaryMinor: 80n,
    },
    {
      employee: row("2", { position_id: "9" }),
      services: 20_000n,
      approvedHours: null,
      salesMinor: 200n,
      salaryMinor: 90n,
    },
  ]);
  assert.equal(position.positionId, "9");
  assert.equal(position.employees, 2);
  assert.equal(position.services, 30_000n);
  assert.equal(position.approvedHours, null);
  assert.equal(position.salesMinor, 300n);
  assert.equal(position.salaryMinor, 170n);
});
