import test from "node:test";
import assert from "node:assert/strict";
import {
  exactMinorMoney,
  parsePayrollReconciliation,
  reconciliationPath,
} from "../src/features/payroll/payroll-reconciliation-model";
import { createPayrollReader } from "../src/features/payroll/payroll-model";
const side = {
  state: "available",
  amountMinor: "900719925474099301",
  dateFrom: "2026-10-01",
  dateTo: "2026-10-14",
  coverage: { complete: true },
  issues: [] as { code: string; message: string }[],
};
const fixture = () => ({
  dateFrom: side.dateFrom,
  dateTo: side.dateTo,
  capturedAt: "2026-11-02T00:00:00Z",
  rows: [
    {
      employeeId: "1",
      employeeName: "Тест",
      branchId: "2",
      source: { ...side },
      crm: { ...side },
      differenceMinor: "0",
    },
  ],
  source: {
    state: "available",
    amountMinor: side.amountMinor,
    coverage: { complete: true, availableRows: 1, totalRows: 1 },
    issues: [] as { code: string; message: string }[],
  },
  crm: {
    state: "available",
    amountMinor: side.amountMinor,
    coverage: { complete: true, availableRows: 1, totalRows: 1 },
    issues: [] as { code: string; message: string }[],
  },
});
test("exact money keeps arbitrary precision and unknown separate from zero", () => {
  assert.equal(
    exactMinorMoney("900719925474099301").replace(/\s/g, ""),
    "9007199254740993,01₽",
  );
  assert.equal(exactMinorMoney(null), "—");
  assert.equal(exactMinorMoney("0"), "0,00 ₽");
});
test("parses partial known amounts and rejects invented differences", () => {
  const input = fixture();
  input.rows[0].source = {
    ...side,
    state: "incomplete",
    coverage: { complete: false },
    issues: [{ code: "PARTIAL", message: "Неполный период" }],
  };
  input.rows[0].differenceMinor = null as unknown as string;
  input.source.coverage.complete = false;
  input.source.state = "incomplete";
  assert.equal(
    parsePayrollReconciliation(input).rows[0].source.amountMinor,
    side.amountMinor,
  );
  input.rows[0].differenceMinor = "0";
  assert.throws(() => parsePayrollReconciliation(input));
  input.rows[0].differenceMinor = null as unknown as string;
  input.rows[0].source.dateTo = "2026-02-30";
  assert.throws(() => parsePayrollReconciliation(input));
});
test("preserves global errors with no rows", () => {
  const input = fixture();
  input.rows = [];
  input.source = {
    state: "error",
    amountMinor: null as unknown as string,
    coverage: { complete: false, availableRows: 0, totalRows: 0 },
    issues: [{ code: "FAIL", message: "Ошибка источника" }],
  };
  input.crm = { ...input.source, state: "missing", issues: [] };
  assert.equal(
    parsePayrollReconciliation(input).source.issues[0].message,
    "Ошибка источника",
  );
});
test("builds scoped path and rejects invalid dates", () => {
  const scope = {
    networkId: "1",
    branchId: "2",
    employeeId: "3",
    view: "period" as const,
    dateFrom: "2026-10-01",
    dateTo: "2026-10-14",
  };
  assert.match(reconciliationPath(scope)!, /branchId=2&employeeId=3/);
  assert.equal(reconciliationPath({ ...scope, dateTo: "2026-02-30" }), null);
});
test("cancelled reader rejects a late response", async () => {
  let resolve!: (value: string) => void;
  const reader = createPayrollReader(
    () =>
      new Promise<string>((r) => {
        resolve = r;
      }),
  );
  const pending = reader.read("old");
  reader.cancel();
  resolve("old context");
  await assert.rejects(pending, { name: "AbortError" });
});

test("known incomplete CRM remains visible and cannot have a difference", () => {
  const input = fixture();
  input.rows[0].crm = {
    ...side,
    state: "incomplete",
    coverage: { complete: false },
    issues: [{ code: "CRM_PARTIAL", message: "Неполный охват CRM" }],
  };
  input.rows[0].differenceMinor = null as unknown as string;
  assert.throws(() => parsePayrollReconciliation(input));
  input.crm.coverage.complete = false;
  input.crm.state = "incomplete";
  const parsed = parsePayrollReconciliation(input);
  assert.equal(parsed.rows[0].crm.amountMinor, side.amountMinor);
  assert.equal(parsed.rows[0].crm.state, "incomplete");
  assert.equal(parsed.rows[0].differenceMinor, null);
  input.rows[0].differenceMinor = "0";
  assert.throws(() => parsePayrollReconciliation(input));
});

test("reconciliation transport only permits GET", async () => {
  const { allowedRoute } = await import("../src/server/transport");
  const path = ["v1", "payroll", "reconciliation"];
  assert.equal(allowedRoute(path, "GET"), true);
  for (const method of ["POST", "PATCH", "DELETE"])
    assert.equal(allowedRoute(path, method), false);
});
