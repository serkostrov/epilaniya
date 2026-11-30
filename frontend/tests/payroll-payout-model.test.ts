import test from "node:test";
import assert from "node:assert/strict";
import type { Schema } from "../src/lib/types";
import type { PayrollTableRow } from "../src/features/payroll/payroll-model";
import {
  canPayPayrollRow,
  payrollHasMode,
} from "../src/features/payroll/payroll-payout-model";
import { canConfigurePayroll } from "../src/features/payroll/payroll-editor-model";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import {
  buildRequest,
  requestToDraft,
} from "../src/features/commands/schema-model";

test("the real command serializer retains create-only and accrual branch safeguards", () => {
  const attendance = {
    networkId: "1",
    mode: "record_attendance",
    createOnly: true,
    employeeId: "7",
    branchId: "2",
    workDate: "2026-11-11",
    hours: "8",
    shifts: "1",
    source: { kind: "manual" },
    approve: false,
  };
  const payout = {
    networkId: "1",
    mode: "payroll_payout",
    accrualBranchId: "2",
    periodId: "4",
    runId: "5",
    employeeId: "7",
    cashAccountId: "3",
    categoryId: "8",
    amountMinor: "750",
  };
  for (const [code, value] of [
    ["WF-22", attendance],
    ["WF-30", payout],
  ] as const) {
    const schema = WORKFLOW_INPUT_SCHEMAS[code];
    const draft = requestToDraft(schema, value, "Europe/Moscow", code);
    const result = buildRequest(schema, draft, "Europe/Moscow", code);
    assert.deepEqual(result.errors, {});
    assert.equal(result.request?.mode, value.mode);
    if (code === "WF-22") assert.equal(result.request?.createOnly, true);
    else assert.equal(result.request?.accrualBranchId, "2");
  }
});

const modules = [
  "cash_accounts",
  "finance_categories",
  "employees",
  "payroll_periods",
  "payroll_runs",
  "payroll_lines",
  "payroll_adjustments",
  "branches",
];
const schema = (): Schema => ({
  modules: modules.map((handle) => ({
    handle,
    label: handle,
    writeMode: "command",
    fields: [],
  })),
  workflows: [
    {
      code: "WF-30",
      title: "",
      inputSchema: structuredClone(WORKFLOW_INPUT_SCHEMAS["WF-30"]),
    },
    { code: "WF-41", title: "", inputSchema: {} },
  ],
  actor: {
    id: "1",
    networkId: "1",
    roles: [],
    branches: ["2"],
    superuser: false,
  },
  permissions: {
    actions: ["WF-30", "WF-41", "WF-24"],
    operations: ["payroll_payout", "payroll_adjust_prior"],
    editableModules: [],
    readableModules: modules,
  },
});
const row = (): PayrollTableRow => ({
  recordID: "r",
  module: "payroll_overview",
  revision: 0,
  employeeId: "7",
  employeeName: "Сотрудник",
  branchId: "2",
  periodId: "4",
  runId: "5",
  state: "closed",
  payoutReady: true,
  salaryProvenance: "crm",
  salaryMinor: "1000",
  accruedMinor: "1000",
  adjustmentsMinor: "0",
  paidMinor: "250",
  remainingMinor: "750",
});

test("payout requires a complete positive CRM balance and a closed identified run", () => {
  const s = schema();
  assert.equal(canPayPayrollRow(s, row()), true);
  for (const patch of [
    { state: "calculated" },
    { payoutReady: false },
    { payoutReady: undefined },
    { periodId: "" },
    { runId: undefined },
    { employeeId: "" },
    { branchId: "" },
    { salaryProvenance: "yclients" },
    { remainingMinor: "0" },
    { remainingMinor: "-1" },
    { remainingMinor: "1.5" },
    { accruedMinor: null },
    { paidMinor: null },
  ])
    assert.equal(
      canPayPayrollRow(s, { ...row(), ...patch } as PayrollTableRow),
      false,
      JSON.stringify(patch),
    );
});
test("payout requires operation permission, readable references and projected mode", () => {
  const s = schema();
  s.permissions.operations = [];
  assert.equal(canPayPayrollRow(s, row()), false);
  s.permissions.operations = ["payroll_payout"];
  s.permissions.readableModules = modules.filter((m) => m !== "cash_accounts");
  assert.equal(canPayPayrollRow(s, row()), false);
  s.permissions.readableModules = modules;
  const input = s.workflows[0].inputSchema;
  input.properties!.mode!.enum = ["expense"];
  assert.equal(payrollHasMode(s, "WF-30", "payroll_payout"), false);
  assert.equal(canPayPayrollRow(s, row()), false);
});
test("draft adjustments need both commands, operation and readable dependencies", () => {
  const s = schema();
  assert.equal(canConfigurePayroll(s, "payroll_adjustments"), true);
  s.permissions.operations = [];
  assert.equal(canConfigurePayroll(s, "payroll_adjustments"), false);
  s.permissions.operations = ["payroll_adjust_prior"];
  s.permissions.actions = ["WF-41"];
  assert.equal(canConfigurePayroll(s, "payroll_adjustments"), false);
});
