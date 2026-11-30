import test from "node:test";
import assert from "node:assert/strict";
import {
  payrollPeriodFilters,
  payrollTabSearch,
  payrollEmployeeInContext,
  isPayrollOverview,
  parsePayrollOverview,
  payrollCanRunCommand,
  payrollCalculationInitial,
  canReadPayrollOverview,
  createPayrollReader,
  payrollDateRange,
  payrollOverviewPath,
  payrollTableRows,
  payrollSalaryDisplay,
  payrollSalaryTotal,
  payrollVisibleIssues,
  payrollSourceSnapshotLabel,
  readablePayrollModule,
  type PayrollOverview,
} from "../src/features/payroll/payroll-model";
import { payrollTabs } from "../src/features/payroll/payroll-catalog";
import {
  availablePayrollLeaves,
  payrollGroupForLeaf,
} from "../src/features/payroll/payroll-workspace-model";
import { Temporal } from "@js-temporal/polyfill";
import { money } from "../src/lib/format";
import {
  parseMyPayrollResponse,
  selectMyPayrollReport,
} from "../src/features/payroll/my-payroll-model";
import type { Schema } from "../src/lib/types";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import {
  buildRequest,
  requestToDraft,
} from "../src/features/commands/schema-model";
import { initialRequest } from "../src/features/commands/catalog";

const sourceOverview = (): PayrollOverview => ({
  rows: [
    {
      employeeId: "source-demo",
      employeeName: "Пример",
      branchId: "demo",
      accruedMinor: null,
      adjustmentsMinor: null,
      paidMinor: null,
      remainingMinor: null,
      sourceMinor: "90071992547409931",
      differenceMinor: null,
      state: "source",
    },
  ],
  totals: null,
  issues: [],
  coverage: { complete: false, calculationComplete: false, payoutReady: false },
  capturedAt: "2026-10-12T00:00:00Z",
});
test("source capture accepts explicit ISO instants and rejects dates, local times, numeric values and invalid calendars", () => {
  for (const sourceCapturedAsOf of [
    ["2020-10-12T23:15:00Z"],
    ["2020-10-13T02:15:00+03:00"],
    [],
  ])
    assert.equal(
      isPayrollOverview({
        ...sourceOverview(),
        coverage: { ...sourceOverview().coverage, sourceCapturedAsOf },
      }),
      true,
    );
  for (const sourceCapturedAsOf of [
    ["2020-10-12"],
    ["2020-10-12T23:15:00"],
    ["2020-02-30T00:00:00Z"],
    [1600000000],
    "2020-10-12T23:15:00Z",
    null,
  ])
    assert.equal(
      isPayrollOverview({
        ...sourceOverview(),
        coverage: { ...sourceOverview().coverage, sourceCapturedAsOf },
      }),
      false,
    );
});
test("source-only segment does not show a source badge in the accrual table", () => {
  const input = sourceOverview();
  input.rows[0].accruedMinor = "100";
  input.rows[0].segmentProvenance = "yclients";
  input.coverage.sourceCapturedAsOf = [
    "2020-10-12T21:15:00Z",
    "2020-10-13T15:00:00+03:00",
  ];
  assert.equal(payrollSourceSnapshotLabel(input), null);
});
test("multiple source captures do not create an accrual-table badge", () => {
  const input = sourceOverview();
  input.rows[0].accruedMinor = "100";
  input.rows[0].segmentProvenance = "yclients";
  input.coverage.sourceCapturedAsOf = [
    "2020-10-14T20:00:00Z",
    "2020-10-11T21:00:00Z",
  ];
  assert.equal(payrollSourceSnapshotLabel(input), null);
});
test("old responses and own-computed-only views have no source capture badge", () => {
  const input = sourceOverview();
  assert.equal(payrollSourceSnapshotLabel(input), null);
  input.coverage.sourceCapturedAsOf = ["2020-10-12T23:00:00Z"];
  input.rows[0].accruedMinor = "0";
  assert.equal(payrollSourceSnapshotLabel(input), null);
  assert.equal(input.coverage.payoutReady, false);
});
test("salary display prefers own accrual over a different source control", () => {
  assert.deepEqual(
    payrollSalaryDisplay({ accruedMinor: "110", sourceMinor: "100" }),
    { minor: "110", provenance: "crm" },
  );
});
test("known own zero is never replaced by positive YCLIENTS salary", () => {
  assert.deepEqual(
    payrollSalaryDisplay({ accruedMinor: "0", sourceMinor: "100" }),
    { minor: "0", provenance: "crm" },
  );
});
test("source control is not displayed as an accrual even for large values", () => {
  assert.deepEqual(payrollSalaryDisplay(sourceOverview().rows[0]), {
    minor: null,
    provenance: "missing",
  });
});
test("absent source and own salary stay unknown including an omitted control", () => {
  for (const sourceMinor of [null, undefined])
    assert.deepEqual(
      payrollSalaryDisplay({ accruedMinor: null, sourceMinor }),
      { minor: null, provenance: "missing" },
    );
});
test("mapping a source control does not create an accrual or mutate the response", () => {
  const input = sourceOverview(),
    before = structuredClone(input),
    row = payrollTableRows(input)[0];
  assert.equal(row.salaryMinor, null);
  assert.equal(row.salaryProvenance, "missing");
  for (const key of [
    "accruedMinor",
    "adjustmentsMinor",
    "paidMinor",
    "remainingMinor",
    "differenceMinor",
  ])
    assert.equal(row[key], null);
  assert.equal(row.state, "source");
  assert.deepEqual(input, before);
});
test("source controls are never added into an accrual total", () => {
  const input = sourceOverview();
  input.rows.push({
    ...input.rows[0],
    employeeId: "second",
    sourceMinor: "-31",
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
  assert.equal(input.totals, null);
  assert.equal(input.rows[0].accruedMinor, null);
});
test("partial or empty display cannot report a source salary total", () => {
  const input = sourceOverview();
  input.rows.push({
    ...input.rows[0],
    employeeId: "unknown",
    sourceMinor: null,
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
  assert.deepEqual(payrollSalaryTotal({ ...input, rows: [] }), {
    minor: null,
    provenance: "missing",
  });
});
test("an own zero and a source-only row do not create a mixed total", () => {
  const input = sourceOverview();
  input.rows.push({
    ...input.rows[0],
    employeeId: "own",
    accruedMinor: "0",
    sourceMinor: "999",
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
});
test("reported own total remains authoritative and is not replaced by a display sum", () => {
  const input = sourceOverview();
  input.totals = {
    accruedMinor: "0",
    adjustmentsMinor: null,
    paidMinor: null,
    remainingMinor: null,
  };
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: "0",
    provenance: "crm",
  });
});
test("comparison reasons fold only for known salary and never conceal financial or access problems", () => {
  const technical = {
    code: "INCOMPLETE_SOURCE_COVERAGE",
    message: "Проверить источник",
  };
  const critical = [
    "SETTLEMENTS_COVERAGE_REQUIRED",
    "NETWORK_FORBIDDEN",
    "PAYROLL_EVIDENCE_PRIVACY_REQUIRED",
    "UNKNOWN_SERVER_ERROR",
  ].map((code) => ({ code, message: code }));
  assert.deepEqual(
    payrollVisibleIssues([technical, technical, ...critical], false, false),
    critical,
  );
  assert.deepEqual(
    payrollVisibleIssues([technical, ...critical], true, false),
    [technical, ...critical],
  );
  assert.deepEqual(
    payrollVisibleIssues([technical, ...critical], false, true),
    [technical, ...critical],
  );
});
test("known source salary and its display total never enable calculation or closing commands", () => {
  const input = sourceOverview(),
    before = structuredClone(input),
    schema = {
      permissions: { actions: ["WF-22", "WF-23"] },
    } as unknown as Schema;
  payrollTableRows(input);
  payrollSalaryTotal(input);
  for (const code of ["WF-22", "WF-23"] as const)
    assert.equal(payrollCanRunCommand(schema, input, code), false);
  assert.deepEqual(input, before);
});

test("payroll calendar dates stay inclusive and reject invalid/reversed ranges", () => {
  assert.deepEqual(payrollDateRange("day", "2024-02-29", "2024-03-31"), {
    dateFrom: "2024-02-29",
    dateTo: "2024-02-29",
  });
  assert.deepEqual(payrollDateRange("period", "2026-10-01", "2026-10-31"), {
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
  });
  assert.equal(payrollDateRange("period", "2026-10-31", "2026-10-01"), null);
  assert.equal(payrollDateRange("day", "2026-02-29", ""), null);
  assert.equal(payrollDateRange("period", "2026-10-01", ""), null);
  assert.equal(payrollDateRange("day", "2026-10-01T00:00:00Z", ""), null);
});
test("overview request includes every selected scope and never invents a branch", () => {
  const path = payrollOverviewPath({
    networkId: "network&1",
    branchId: "branch1",
    view: "period",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    employeeId: "employee1",
  })!;
  const params = new URL(path, "http://test.local").searchParams;
  assert.equal(params.get("networkId"), "network&1");
  assert.equal(params.get("branchId"), "branch1");
  assert.equal(params.get("employeeId"), "employee1");
  assert.equal(params.get("dateTo"), "2026-10-31");
  assert.equal(params.get("view"), "period");
  const allBranches = payrollOverviewPath({
    networkId: "network1",
    branchId: "",
    view: "settlements",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
  })!;
  assert.equal(
    new URL(allBranches, "http://test.local").searchParams.has("branchId"),
    false,
  );
  assert.equal(
    payrollOverviewPath({
      networkId: "network1",
      branchId: "",
      view: "period",
      dateFrom: "",
      dateTo: "",
    }),
    null,
  );
});
test("salary row mapping retains exact signed amounts and distinguishes employee branches", () => {
  const base = {
    employeeId: "one",
    employeeName: "Demo",
    accruedMinor: "900719925474099312345",
    adjustmentsMinor: "-101",
    paidMinor: "0",
    remainingMinor: "900719925474099312244",
  };
  const overview: PayrollOverview = {
    rows: [
      { ...base, branchId: "a" },
      { ...base, branchId: "b" },
    ],
    totals: base,
    issues: [],
    coverage: { complete: true },
    capturedAt: "2026-10-12T00:00:00Z",
  };
  const mapped = payrollTableRows(overview);
  assert.equal(mapped[0].accruedMinor, base.accruedMinor);
  assert.notEqual(mapped[0].recordID, mapped[1].recordID);
  assert.equal(money(mapped[0].adjustmentsMinor), "-1,01 ₽");
  assert.equal(money(mapped[0].accruedMinor), "9 007 199 254 740 993 123,45 ₽");
  assert.equal(money(undefined), "—");
});
test("overview needs all three readable modules even with a partial schema", () => {
  const handles = ["employees", "payroll_lines", "payroll_periods"];
  const schema = {
    modules: handles.map((handle) => ({ handle })),
    permissions: { readableModules: handles },
  } as unknown as Schema;
  assert.equal(canReadPayrollOverview(schema), true);
  assert.equal(
    canReadPayrollOverview({
      ...schema,
      permissions: {
        ...schema.permissions,
        readableModules: ["employees", "payroll_lines"],
      },
    }),
    false,
  );
  assert.equal(readablePayrollModule(schema, "payroll_rules"), false);
  assert.equal(
    canReadPayrollOverview({ ...schema, modules: schema.modules.slice(1) }),
    false,
  );
});
test("late salary reads reject when filters switch or the component unmounts", async () => {
  const pending: { signal: AbortSignal; resolve: (value: string) => void }[] =
    [];
  const reader = createPayrollReader<string>(
    (_path, signal) =>
      new Promise((resolve) => pending.push({ signal, resolve })),
  );
  const first = reader.read("old-network");
  const rejected = assert.rejects(first, { name: "AbortError" });
  const second = reader.read("new-network");
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve("old-result");
  pending[1].resolve("new-result");
  await rejected;
  assert.equal(await second, "new-result");
  const third = reader.read("unmounted");
  const unmounted = assert.rejects(third, { name: "AbortError" });
  reader.cancel();
  pending[2].resolve("late-result");
  await unmounted;
  const strictModeRetry = reader.read("remounted");
  pending[3].resolve("fresh-result");
  assert.equal(await strictModeRetry, "fresh-result");
});
test("salary tabs preserve requested YCLIENTS labels and order", () => {
  assert.deepEqual(
    payrollTabs.map((tab) => tab.label),
    [
      "Взаиморасчёты",
      "Расчёт за день",
      "Расчёт за период",
      "Правила расчёта",
      "Критерии расчёта",
      "Схемы расчёта",
      "Назначения сотрудникам",
      "Табель",
      "Премии и штрафы",
    ],
  );
});

test("an unresolved source keeps absent totals instead of invented zero amounts", () => {
  const missing: PayrollOverview = {
    rows: [],
    totals: null,
    issues: [
      {
        code: "SOURCE_PREVIEW_NOT_CONFIGURED",
        message: "Нет проверенного источника",
      },
    ],
    coverage: { complete: false },
    capturedAt: "2026-10-12T00:00:00Z",
  };
  assert.deepEqual(payrollTableRows(missing), []);
  assert.equal(missing.totals, null);
});
test("source accrued comparison preserves unknown settlements as absent amounts", () => {
  const source: PayrollOverview = {
    rows: [
      {
        employeeId: "one",
        employeeName: "Demo",
        branchId: "a",
        accruedMinor: "101",
        adjustmentsMinor: null,
        paidMinor: null,
        remainingMinor: null,
        sourceMinor: "100",
        differenceMinor: "1",
      },
    ],
    totals: null,
    coverage: { complete: false },
    issues: [],
    capturedAt: "2026-10-12T00:00:00Z",
  };
  const rows = payrollTableRows(source);
  assert.equal(rows[0].accruedMinor, "101");
  assert.equal(money(rows[0].adjustmentsMinor), "—");
  assert.equal(money(rows[0].paidMinor), "—");
  assert.equal(money(rows[0].remainingMinor), "—");
  assert.equal(rows[0].differenceMinor, "1");
});

test("current month is the default; historical presets and custom dates are preserved", () => {
  assert.deepEqual(
    payrollPeriodFilters(new URLSearchParams(), "period", "2026-10-12"),
    { period: "month", from: "2026-10-01", to: "2026-10-31" },
  );
  assert.equal(
    payrollPeriodFilters(
      new URLSearchParams("period=both"),
      "period",
      "2026-10-12",
    ).period,
    "both",
  );
  assert.deepEqual(
    payrollPeriodFilters(
      new URLSearchParams("period=september"),
      "settlements",
      "2026-10-12",
    ),
    { period: "september", from: "2026-09-16", to: "2026-09-30" },
  );
  assert.deepEqual(
    payrollPeriodFilters(
      new URLSearchParams("period=october"),
      "period",
      "2026-10-12",
    ),
    { period: "october", from: "2026-10-01", to: "2026-10-14" },
  );
  assert.deepEqual(
    payrollPeriodFilters(
      new URLSearchParams("from=2026-01-01&to=2026-01-02"),
      "period",
      "2026-10-12",
    ),
    { period: "custom", from: "2026-01-01", to: "2026-01-02" },
  );
  assert.equal(
    payrollPeriodFilters(new URLSearchParams("from="), "day", "2026-10-12")
      .from,
    "",
  );
  assert.equal(payrollDateRange("day", "0000-01-01", ""), null);
});
test("tab changes retain scope dates and employee but discard list-specific sorting", () => {
  const next = payrollTabSearch(
    new URLSearchParams(
      "tab=day&period=custom&from=2026-09-16&to=2026-09-30&employee=historical&employeeContext=scope&offset=40&sort=name&q=old",
    ),
    "period",
  );
  assert.equal(next.get("employee"), "historical");
  assert.equal(next.get("from"), "2026-09-16");
  assert.equal(next.get("employeeContext"), "scope");
  assert.equal(next.get("tab"), "period");
  for (const key of ["offset", "sort", "q"]) assert.equal(next.has(key), false);
  assert.equal(payrollEmployeeInContext(next, "scope"), "historical");
  assert.equal(
    payrollEmployeeInContext(next, "different-actor-network-branch"),
    "",
  );
  assert.equal(payrollEmployeeInContext(next, "scope", true), "");
});
test("source-only and blocked rows retain absent calculation instead of source expected amount", () => {
  const source = {
    rows: [
      {
        employeeId: "historical",
        employeeName: "Example",
        branchId: "a",
        accruedMinor: null,
        adjustmentsMinor: null,
        paidMinor: null,
        remainingMinor: null,
        sourceMinor: "90071992547409931",
        differenceMinor: null,
        state: "blocked",
        issues: [{ code: "MISSING_ASSIGNMENT", message: "Нет назначения" }],
      },
    ],
    totals: null,
    issues: [],
    coverage: {
      complete: false,
      calculationComplete: false,
      payoutReady: false,
    },
    capturedAt: "2026-10-12T00:00:00Z",
  };
  assert.equal(isPayrollOverview(source), true);
  assert.equal(
    money(payrollTableRows(parsePayrollOverview(source))[0].accruedMinor),
    "—",
  );
  assert.equal(
    isPayrollOverview({
      ...source,
      rows: [{ ...source.rows[0], sourceMinor: 90071992547409931 }],
    }),
    false,
  );
  assert.equal(isPayrollOverview({ ...source, rows: [null] }), false);
  assert.equal(
    isPayrollOverview({
      ...source,
      rows: [{ ...source.rows[0], issues: [{ code: "missing" }] }],
    }),
    false,
  );
});
test("CRM preview can calculate without payments; closing needs one current native run", () => {
  const schema = { permissions: { actions: ["WF-22", "WF-23"] } } as Schema;
  const overview: PayrollOverview = {
    rows: [
      {
        employeeId: "one",
        employeeName: "Example",
        branchId: "a",
        periodId: "1",
        runId: "2",
        state: "calculated",
        accruedMinor: "100",
        adjustmentsMinor: "0",
        paidMinor: "0",
        remainingMinor: "100",
      },
    ],
    totals: null,
    issues: [],
    coverage: { complete: true },
    capturedAt: "2026-10-12T00:00:00Z",
  };
  assert.equal(payrollCanRunCommand(schema, overview, "WF-22"), false);
  const ready = {
    ...overview,
    coverage: {
      complete: true,
      calculationReady: true,
      closingReady: true,
      payoutReady: false,
    },
  };
  assert.equal(payrollCanRunCommand(schema, ready, "WF-22"), true);
  assert.equal(payrollCanRunCommand(schema, ready, "WF-23"), true);
  const preview = {
    ...ready,
    rows: [
      {
        ...ready.rows[0],
        state: "preview",
        periodId: undefined,
        runId: undefined,
      },
    ],
    coverage: { ...ready.coverage, closingReady: false },
  };
  assert.equal(payrollCanRunCommand(schema, preview, "WF-22"), true);
  assert.equal(payrollCanRunCommand(schema, preview, "WF-23"), false);
  assert.equal(
    payrollCanRunCommand(
      { permissions: { actions: [] } } as unknown as Schema,
      preview,
      "WF-22",
    ),
    false,
  );
  assert.equal(
    payrollCanRunCommand(
      schema,
      { ...ready, rows: [{ ...ready.rows[0], state: "preview" }] },
      "WF-23",
    ),
    false,
  );
  assert.equal(
    payrollCanRunCommand(
      schema,
      {
        ...ready,
        coverage: {
          complete: false,
          payoutReady: true,
          calculationReady: false,
        },
      },
      "WF-22",
    ),
    false,
  );
  for (const rows of [
    [{ ...ready.rows[0], state: "closed" }],
    [{ ...ready.rows[0], runId: undefined }],
    [ready.rows[0], { ...ready.rows[0], periodId: "3", runId: "4" }],
  ])
    assert.equal(
      payrollCanRunCommand(schema, { ...ready, rows }, "WF-23"),
      false,
    );
});
test("calculate dialog preserves the selected scope through the real WF-22 form serializer", () => {
  const context = {
    networkId: "1",
    branchId: "2",
    employeeId: "3",
    view: "period" as const,
    dateFrom: "2026-10-20",
    dateTo: "2026-10-31",
  };
  const initial = payrollCalculationInitial(context)!;
  assert.deepEqual(initial, {
    networkId: "1",
    mode: "calculate",
    periodFrom: "2026-10-20",
    periodTo: "2026-10-31",
    branchIds: ["2"],
    employeeIds: ["3"],
  });
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-22"];
  const draft = requestToDraft(
    schema,
    initialRequest("WF-22", "1", "2", initial),
    "Europe/Moscow",
    "WF-22",
  );
  const built = buildRequest(schema, draft, "Europe/Moscow", "WF-22");
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request, initial);
  assert.deepEqual(
    payrollCalculationInitial({ ...context, branchId: "", employeeId: "" }),
    {
      networkId: "1",
      mode: "calculate",
      periodFrom: "2026-10-20",
      periodTo: "2026-10-31",
    },
  );
  for (const changed of [
    { networkId: "" },
    { branchId: "other" },
    { employeeId: "0" },
    { dateFrom: "2026-10-32" },
    { dateFrom: "2026-11-01" },
  ])
    assert.equal(payrollCalculationInitial({ ...context, ...changed }), null);
  assert.deepEqual(
    payrollCalculationInitial({
      ...context,
      networkId: "4",
      branchId: "5",
      employeeId: "6",
      view: "day",
    }),
    {
      networkId: "4",
      mode: "calculate",
      periodFrom: "2026-10-20",
      periodTo: "2026-10-20",
      branchIds: ["5"],
      employeeIds: ["6"],
    },
  );
});
test("cleanup of an old context reader cannot cancel its replacement", async () => {
  let finishOld!: (value: string) => void, finishNew!: (value: string) => void;
  const old = createPayrollReader<string>(
    () =>
      new Promise((resolve) => {
        finishOld = resolve;
      }),
  );
  const replacement = createPayrollReader<string>(
    () =>
      new Promise((resolve) => {
        finishNew = resolve;
      }),
  );
  const oldResult = old.read("old-employee");
  const rejected = assert.rejects(oldResult, { name: "AbortError" });
  const next = replacement.read("new-employee");
  old.cancel();
  finishOld("late");
  finishNew("current");
  await rejected;
  assert.equal(await next, "current");
});

test("legacy leaf links map to their workspace groups", () => {
  for (const id of ["day", "period", "periods", "lines", "analytics"])
    assert.equal(payrollGroupForLeaf(id), "calculation");
  for (const id of ["schemes", "rules", "criteria", "assignments"])
    assert.equal(payrollGroupForLeaf(id), "settings");
  assert.equal(payrollGroupForLeaf("settlements"), "settlements");
  assert.equal(payrollGroupForLeaf("attendance"), "attendance");
  assert.equal(payrollGroupForLeaf("adjustments"), "adjustments");
  assert.equal(payrollGroupForLeaf("unknown"), undefined);
});
test("current month follows the workspace local calendar and explicit dates win", () => {
  const instant = Temporal.Instant.from("2026-10-31T22:30:00Z");
  const local = instant
    .toZonedDateTimeISO("Europe/Volgograd")
    .toPlainDate()
    .toString();
  assert.deepEqual(
    payrollPeriodFilters(new URLSearchParams(), "period", local),
    { period: "month", from: "2026-11-01", to: "2026-11-30" },
  );
  assert.deepEqual(
    payrollPeriodFilters(
      new URLSearchParams("period=october&from=2025-02-01&to=2025-02-28"),
      "period",
      local,
    ),
    { period: "custom", from: "2025-02-01", to: "2025-02-28" },
  );
});

test("moved finance views require both owner access and readable modules", () => {
  const handles = ["employees", "payroll_lines", "payroll_periods"];
  const schema = {
    modules: handles.map((handle) => ({ handle })),
    actor: { superuser: false, roles: ["owner"] },
    permissions: { readableModules: handles },
  } as unknown as Schema;
  const ids = (value: Schema) =>
    availablePayrollLeaves(value).map((leaf) => leaf.id);
  assert.ok(ids(schema).includes("analytics"));
  assert.ok(ids(schema).includes("periods"));
  assert.ok(ids(schema).includes("lines"));
  const restricted = { ...schema, actor: { ...schema.actor, roles: [] } };
  assert.ok(!ids(restricted).includes("analytics"));
  assert.ok(!ids(restricted).includes("periods"));
  assert.ok(!ids(restricted).includes("lines"));
  const withoutLines = {
    ...schema,
    permissions: {
      ...schema.permissions,
      readableModules: ["employees", "payroll_periods"],
    },
  };
  assert.ok(!ids(withoutLines).includes("lines"));
  assert.ok(!ids(withoutLines).includes("period"));
});
test("a known source slice does not become a total for an uncovered range", () => {
  const input = sourceOverview();
  input.issues.push({
    code: "SOURCE_RANGE_INCOMPLETE",
    message: "Нет данных за часть периода",
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
  assert.equal(payrollTableRows(input)[0].salaryMinor, null);
});
test("confirmed accrual total survives a separate payout issue", () => {
  const input = sourceOverview();
  input.totals = {
    accruedMinor: "1200",
    adjustmentsMinor: null,
    paidMinor: null,
    remainingMinor: null,
  };
  input.issues.push({
    code: "PAYROLL_PAYOUT_SCOPE_INCOMPLETE",
    message: "Выплаты не подтверждены",
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: "1200",
    provenance: "crm",
  });
});
test("separate segments never produce an invented total even when every row has a value", () => {
  const input = sourceOverview();
  input.coverage.segmented = true;
  input.rows.push({
    ...input.rows[0],
    accruedMinor: "100",
    sourceMinor: null,
    segmentProvenance: "ledger",
  });
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
});
test("a YCLIENTS segment calculation is not shown as an accrual", () => {
  assert.deepEqual(
    payrollSalaryDisplay({
      accruedMinor: "500",
      sourceMinor: "500",
      segmentProvenance: "yclients",
    }),
    { minor: null, provenance: "missing" },
  );
});

test("a YCLIENTS segment cannot create an accrual total even when totals are supplied", () => {
  const input = sourceOverview();
  input.rows[0].accruedMinor = "500";
  input.rows[0].segmentProvenance = "yclients";
  input.totals = {
    accruedMinor: "500",
    adjustmentsMinor: null,
    paidMinor: null,
    remainingMinor: null,
  };
  assert.equal(payrollTableRows(input)[0].salaryMinor, null);
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
});
test("incomplete calculation cannot become a total even when issues were redacted", () => {
  const input = sourceOverview();
  input.rows[0].accruedMinor = "1000";
  input.coverage.calculationComplete = false;
  input.issues = [];
  assert.deepEqual(payrollSalaryTotal(input), {
    minor: null,
    provenance: "missing",
  });
});
test("a paid historical visit is shown with YCLIENTS provenance, while source report controls remain absent", () => {
  assert.deepEqual(
    payrollSalaryDisplay({
      accruedMinor: "1000",
      sourceMinor: "999999",
      calculationProvenance: "yclients_paid",
    }),
    { minor: "1000", provenance: "yclients" },
  );
  assert.deepEqual(
    payrollSalaryDisplay({
      accruedMinor: "2000",
      sourceMinor: null,
      calculationProvenance: "mixed",
    }),
    { minor: "2000", provenance: "mixed" },
  );
});

test("personal payroll preserves confirmed report origin and accepts the existing source report", () => {
  const base = {
    employeeName: "Пример",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    periods: [{ dateFrom: "2026-10-01", dateTo: "2026-10-31" }],
    overview: sourceOverview(),
  };
  const report = {
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    amountMinor: "12345",
  };
  assert.deepEqual(
    parseMyPayrollResponse({
      ...base,
      yclientsReport: { ...report, origin: "confirmed" },
    }).yclientsReport,
    { ...report, origin: "confirmed" },
  );
  assert.deepEqual(
    parseMyPayrollResponse({ ...base, yclientsReport: report }).yclientsReport,
    report,
  );
  assert.equal(
    parseMyPayrollResponse({
      ...base,
      yclientsReport: { ...report, amountMinor: "bad" },
    }).yclientsReport,
    null,
  );
});

test("confirmed personal report follows the selected period while source report remains fixed", () => {
  const source = {
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    amountMinor: "100",
  };
  const confirmed = {
    dateFrom: "2026-11-01",
    dateTo: "2026-11-30",
    amountMinor: "200",
    origin: "confirmed" as const,
  };
  assert.deepEqual(selectMyPayrollReport(source, confirmed), confirmed);
  assert.deepEqual(selectMyPayrollReport(source, null), source);
  assert.equal(selectMyPayrollReport(confirmed, null), null);
  assert.deepEqual(selectMyPayrollReport(confirmed, confirmed), confirmed);
});
