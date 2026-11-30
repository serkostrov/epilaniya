import assert from "node:assert/strict";
import test from "node:test";
import type { RecordData } from "@/lib/types";
import { projectPayrollFacts } from "./finance-payroll-model";
import {
  dailyPayrollPeriod,
  payrollSalaryKey,
  payrollSalaryLines,
  readPayrollSalary,
  type PayrollReadContext,
} from "./finance-payroll-read";

const day = "2026-09-28";
const context: PayrollReadContext = {
  actorScope: "user-1:role-1:branches-3",
  networkId: "1",
  branchId: "3",
  employeeId: "4",
  positionId: "5",
  viewId: "day",
  from: day,
  to: day,
};
const row = (
  recordID: string,
  values: Record<string, unknown>,
): RecordData => ({
  recordID,
  module: "test",
  revision: 1,
  network_id: "1",
  ...values,
});
const period = row("10", {
  period_from: day,
  period_to: day,
  active_run_id: "11",
  state: "calculated",
});
const run = row("11", { period_id: "10", state: "succeeded" });
const line = row("12", {
  payroll_run_id: "11",
  branch_id: "3",
  employee_id: "4",
  amount_minor: "123456789012345",
});

function harness(
  overrides: {
    run?: RecordData;
    current?: RecordData;
    lines?: RecordData[];
    waitForLines?: Promise<void>;
    failLines?: boolean;
  } = {},
) {
  const calls: unknown[][] = [];
  return {
    calls,
    reader: {
      async get(
        module: "payroll_runs" | "payroll_periods",
        id: string,
        network: string,
      ) {
        calls.push(["GET", module, id, network]);
        return module === "payroll_runs"
          ? (overrides.run ?? run)
          : (overrides.current ?? period);
      },
      async lines(network: string, filters: Record<string, string>) {
        calls.push(["GET", "payroll_lines", network, filters]);
        await overrides.waitForLines;
        if (overrides.failLines) throw new Error("Страница расчёта недоступна");
        return overrides.lines ?? [line];
      },
    },
  };
}

test("only one exact saved day is selected; a covering month never substitutes for it", () => {
  const month = {
    ...period,
    recordID: "20",
    period_from: "2026-09-01",
    period_to: "2026-09-30",
  };
  assert.equal(dailyPayrollPeriod([month], day), undefined);
  assert.equal(dailyPayrollPeriod([], day), undefined);
  assert.equal(dailyPayrollPeriod([month, period], day), period);
  assert.equal(dailyPayrollPeriod([period], "2026-09-29"), undefined);
  assert.equal(projectPayrollFacts("4", [], [], [], null).salaryMinor, null);
  assert.throws(
    () => dailyPayrollPeriod([period, { ...period, recordID: "21" }], day),
    /несколько/,
  );
});

for (const state of ["calculated", "closed"]) {
  test(`the exact ${state} daily run is read without calculation or rounding`, async () => {
    const saved = { ...period, state };
    const { reader, calls } = harness({ current: saved });
    const snapshot = await readPayrollSalary(context, saved, reader);
    const lines = payrollSalaryLines(
      snapshot,
      payrollSalaryKey(context, saved),
    );
    assert.deepEqual(lines, [line]);
    assert.equal(
      projectPayrollFacts("4", [], [], [], lines).salaryMinor,
      123456789012345n,
    );
    assert.deepEqual(calls, [
      ["GET", "payroll_runs", "11", "1"],
      [
        "GET",
        "payroll_lines",
        "1",
        {
          "filter.payroll_run_id": "11",
          "filter.branch_id": "3",
          "filter.employee_id": "4",
        },
      ],
      ["GET", "payroll_periods", "10", "1"],
    ]);
  });
}

test("an explicitly selected monthly period retains its complete saved salary", async () => {
  const month = {
    ...period,
    period_from: "2026-09-01",
    period_to: "2026-09-30",
  };
  const selected = {
    ...context,
    viewId: period.recordID,
    from: month.period_from,
    to: month.period_to,
  };
  const { reader } = harness({ current: month });
  const snapshot = await readPayrollSalary(selected, month, reader);
  assert.equal(
    projectPayrollFacts("4", [], [], [], snapshot.lines).salaryMinor,
    123456789012345n,
  );
});

test("the day context cannot request a range even if it matches a monthly period", async () => {
  const month = {
    ...period,
    period_from: "2026-09-01",
    period_to: "2026-09-30",
  };
  const { reader, calls } = harness({ current: month });
  await assert.rejects(
    readPayrollSalary(
      { ...context, from: month.period_from, to: month.period_to },
      month,
      reader,
    ),
    /не соответствует/,
  );
  assert.equal(calls.length, 0);
});

for (const invalid of [
  { state: "open" },
  { active_run_id: null },
  { active_run_id: "../11" },
  { period_from: "2026-09-01" },
  { period_to: "2026-09-30" },
  { network_id: "2" },
]) {
  test(`unavailable or mismatched period cannot produce salary: ${JSON.stringify(invalid)}`, async () => {
    const { reader, calls } = harness();
    await assert.rejects(
      readPayrollSalary(context, { ...period, ...invalid }, reader),
    );
    assert.equal(
      calls.some((call) => call[1] === "payroll_lines"),
      false,
    );
  });
}

for (const invalid of [
  { state: "running" },
  { state: "failed" },
  { period_id: "20" },
  { recordID: "21" },
  { network_id: "2" },
]) {
  test(`an unreadable or unconfirmed run cannot authorize lines: ${JSON.stringify(invalid)}`, async () => {
    const { reader, calls } = harness({ run: { ...run, ...invalid } });
    await assert.rejects(readPayrollSalary(context, period, reader));
    assert.equal(calls.length, 1);
  });
}

test("read permission failure propagates before any salary rows are accepted", async () => {
  const { reader } = harness();
  reader.get = async () => {
    throw new Error("ROLE_FORBIDDEN");
  };
  await assert.rejects(
    readPayrollSalary(context, period, reader),
    /ROLE_FORBIDDEN/,
  );
});

for (const invalid of [
  { active_run_id: "21" },
  { state: "closed" },
  { recordID: "20" },
  { revision: 2 },
  { period_from: "2026-09-01" },
  { period_to: "2026-09-30" },
  { network_id: "2" },
]) {
  test(`a period that changes while lines load is rejected: ${JSON.stringify(invalid)}`, async () => {
    const { reader, calls } = harness({ current: { ...period, ...invalid } });
    await assert.rejects(readPayrollSalary(context, period, reader));
    assert.equal(calls.at(-1)?.[1], "payroll_periods");
  });
}

for (const invalid of [
  { payroll_run_id: "21" },
  { network_id: "2" },
  { branch_id: "30" },
  { employee_id: "40" },
]) {
  test(`line scope mismatches fail closed: ${JSON.stringify(invalid)}`, async () => {
    const { reader } = harness({ lines: [{ ...line, ...invalid }] });
    await assert.rejects(
      readPayrollSalary(context, period, reader),
      /не соответствуют/,
    );
  });
}

test("all accessible branches/employees use the same run without imposing an unrelated filter", async () => {
  const all = { ...context, branchId: "", employeeId: "", positionId: "all" };
  const other = { ...line, recordID: "13", branch_id: "30", employee_id: "40" };
  const { reader, calls } = harness({ lines: [line, other] });
  const snapshot = await readPayrollSalary(all, period, reader);
  assert.deepEqual(calls[1], [
    "GET",
    "payroll_lines",
    "1",
    { "filter.payroll_run_id": "11" },
  ]);
  assert.deepEqual(snapshot.lines, [line, other]);
});

test("failed pagination never produces a partial salary snapshot", async () => {
  const { reader, calls } = harness({ failLines: true });
  await assert.rejects(readPayrollSalary(context, period, reader), /Страница/);
  assert.equal(calls.length, 2);
});

test("late salary responses cannot enter another actor/network/branch/day/position/employee/period/run view", async () => {
  let complete!: () => void;
  const waitForLines = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const { reader, calls } = harness({ waitForLines });
  const pending = readPayrollSalary(context, period, reader);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  const changedContexts: PayrollReadContext[] = [
    { ...context, actorScope: "user-2:role-1:branches-3" },
    { ...context, actorScope: "user-1:role-2:branches-30" },
    { ...context, networkId: "2" },
    { ...context, branchId: "30" },
    { ...context, from: "2026-09-29", to: "2026-09-29" },
    { ...context, positionId: "50" },
    { ...context, employeeId: "40" },
    { ...context, viewId: "20" },
  ];
  complete();
  const snapshot = await pending;
  assert.deepEqual(calls.at(-1), ["GET", "payroll_periods", "10", "1"]);
  for (const changed of changedContexts)
    assert.equal(
      payrollSalaryLines(snapshot, payrollSalaryKey(changed, period)),
      null,
    );
  for (const changed of [
    { recordID: "20" },
    { revision: 2 },
    { state: "closed" },
    { active_run_id: "21" },
  ])
    assert.equal(
      payrollSalaryLines(
        snapshot,
        payrollSalaryKey(context, { ...period, ...changed }),
      ),
      null,
    );
  assert.equal(payrollSalaryLines(snapshot, null), null);
  assert.deepEqual(
    payrollSalaryLines(snapshot, payrollSalaryKey(context, period)),
    [line],
  );
});

test("an empty successful run leaves absent employee salary unavailable rather than inventing zero", async () => {
  const { reader } = harness({ lines: [] });
  const snapshot = await readPayrollSalary(context, period, reader);
  assert.equal(
    projectPayrollFacts("4", [], [], [], snapshot.lines).salaryMinor,
    null,
  );
});
