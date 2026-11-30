import test from "node:test";
import assert from "node:assert/strict";
import { validateAccountingResponse } from "./management-report-model";
const base = {
  networkId: "n",
  branchId: "b",
  asOf: "2026-01-01",
  runs: [
    {
      recordID: "r",
      period_from: "2026-01-01",
      period_to: "2026-01-31",
      accountingPolicyId: "p",
      branchIds: ["b"],
    },
  ],
  selectedRunId: "r",
  report: {
    revenue_minor: "-200",
    expenses_minor: "-50",
    result_minor: "-150",
    entry_count: 2,
    complete: true,
  },
};
test("report accepts exact negative net amounts", () =>
  assert.equal(
    validateAccountingResponse(base, "n", "b", "r").report?.result_minor,
    "-150",
  ));
test("report fails closed for scope, incomplete data and inconsistent result", () => {
  for (const value of [
    { ...base, branchId: "other" },
    { ...base, selectedRunId: "other" },
    { ...base, report: { ...base.report, complete: false } },
    { ...base, report: { ...base.report, result_minor: "0" } },
    { ...base, runs: [] },
  ])
    assert.throws(() => validateAccountingResponse(value, "n", "b", "r"));
});
