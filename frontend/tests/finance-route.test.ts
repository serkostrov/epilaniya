import assert from "node:assert/strict";
import test from "node:test";
import { legacyFinancePayrollTarget } from "../src/features/finance/finance-route";
import { allowedRoute } from "../src/server/transport";

test("the accounting snapshot endpoint is available through the authenticated transport for reads only", () => {
  assert.equal(allowedRoute(["v1", "finance", "accounting"], "GET"), true);
  for (const method of ["POST", "PATCH", "DELETE"])
    assert.equal(allowedRoute(["v1", "finance", "accounting"], method), false);
});

test("moved finance links keep their filters and select the corresponding payroll view", () => {
  for (const [oldTab, newTab] of Object.entries({
    payroll_periods: "periods",
    payroll_lines: "lines",
    payroll_overview: "period",
    analytics: "analytics",
  })) {
    const target = legacyFinancePayrollTarget(
      new URLSearchParams({
        tab: oldTab,
        from: "2026-11-01",
        to: "2026-11-11",
        q: "Иванова",
        status: "closed",
      }),
    );
    assert.ok(target);
    const url = new URL(target, "http://localhost");
    assert.equal(url.pathname, "/payroll");
    assert.equal(url.searchParams.get("tab"), newTab);
    assert.equal(url.searchParams.get("q"), "Иванова");
    assert.equal(url.searchParams.get("status"), "closed");
    assert.equal(url.searchParams.get("from"), "2026-11-01");
    assert.equal(url.searchParams.get("to"), "2026-11-11");
  }
});

test("ordinary and unknown finance tabs remain in finance", () => {
  for (const tab of [
    "",
    "money_movements",
    "sales",
    "accounting_entries",
    "reconciliation",
    "unknown",
  ])
    assert.equal(
      legacyFinancePayrollTarget(new URLSearchParams({ tab })),
      null,
    );
});
