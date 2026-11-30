import { strict as assert } from "node:assert";
import { test } from "node:test";
import { summarizeScheme } from "../src/features/payroll/payroll-assignment-model";
import {
  prepareIntent,
  persistIntent,
  readIntent,
  settleIntent,
} from "../src/features/commands/intent";
import type { RecordData } from "../src/lib/types";

const record = (
  module: string,
  recordID: string,
  values: Record<string, unknown> = {},
): RecordData => ({ module, recordID, revision: 1, ...values });
const scheme = record("motivation_schemes", "1", {
  publication_state: "published",
  calculation_mode: "yclients_v1",
  name: "Тестовая схема",
});
const link = record("payroll_scheme_rules", "2", {
  scheme_id: "1",
  rule_id: "3",
  branch_id: "4",
  sort_order: "0",
});
const rule = record("payroll_rules", "3", {
  publication_state: "published",
  rule_json: {
    format: "yclients_v1",
    roundingPolicy: "half_up_per_fact",
    roundingVersion: "minor-per-fact-half-up-v1",
    salary: {
      fixedMinor: "0",
      unit: "day",
      minimumMinor: "0",
      minimumUnit: "day",
    },
    group: {
      perAttendedClient: false,
      attendedReward: { type: "fixed", amountMinor: "0" },
      emptyReward: { type: "fixed", amountMinor: "0" },
    },
    booking: {
      createdRecordMinor: "0",
      createdServiceReward: { type: "fixed", amountMinor: "0" },
      onlineAttendedServiceReward: { type: "fixed", amountMinor: "0" },
    },
    turnover: { rateBps: "0" },
    promotionReward: { type: "fixed", amountMinor: "0" },
    metadata: { unsupportedInputs: [] },
    services: {
      defaultReward: { type: "percentage", rateBps: "1500" },
      exceptions: [
        {
          itemId: "22",
          categoryId: "21",
          reward: { type: "percentage", rateBps: "2200" },
        },
      ],
    },
    goods: {
      defaultReward: { type: "percentage", rateBps: "500" },
      exceptions: [],
    },
    deductions: {
      discount: true,
      cashback: true,
      certificate: false,
      package: false,
      promotionDiscount: true,
      serviceCost: false,
      goodsCost: false,
      costBeforeDiscount: false,
      serviceVat: false,
      goodsVat: false,
    },
  },
});
test("published complete branch graph displays actual base rates and exceptions", () => {
  const result = summarizeScheme(scheme, [link], [rule], "4")!;
  assert.equal(result.summary, "Услуги 15% · товары 5%");
  assert.deepEqual(result.exceptions, [
    { kind: "services", itemId: "22", rate: "22%" },
  ]);
  assert.equal(result.complex, false);
  assert.deepEqual(result.deductions, [
    "Скидка записи",
    "Кешбэк",
    "Скидка по акции",
  ]);
});
test("unavailable and inconsistent graphs never become zero-rate schemes", () => {
  assert.equal(summarizeScheme(scheme, [link], [], "4"), null);
  assert.equal(
    summarizeScheme(scheme, [{ ...link, branch_id: "5" }], [rule], "4"),
    null,
  );
  assert.equal(
    summarizeScheme(
      { ...scheme, publication_state: "draft" },
      [link],
      [rule],
      "4",
    ),
    null,
  );
  assert.equal(
    summarizeScheme(scheme, [link], [{ ...rule, rule_json: {} }], "4")?.summary,
    null,
  );
  assert.equal(
    summarizeScheme(
      scheme,
      [link, { ...link, recordID: "9", criterion_id: "8", sort_order: "1" }],
      [rule],
      "4",
    )?.complex,
    true,
  );
});
test("unknown result can only replay the exact operation in its original scope", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  const scope = { userId: "1", networkId: "2", code: "WF-41" };
  const request = {
    networkId: "2",
    action: "assignment_save",
    values: {
      employeeId: "3",
      branchId: "4",
      schemeId: "5",
      validFrom: "2027-01-01",
    },
  };
  const operation = prepareIntent(scope, request, null, "test-key-0001");
  persistIntent(storage, operation);
  const current = readIntent(storage, scope)!;
  assert.equal(prepareIntent(scope, request, current).key, operation.key);
  for (const field of ["employeeId", "branchId", "schemeId"] as const)
    assert.throws(() =>
      prepareIntent(
        scope,
        { ...request, values: { ...request.values, [field]: "9" } },
        current,
      ),
    );
  assert.equal(readIntent(storage, { ...scope, userId: "9" }), null);
  assert.equal(readIntent(storage, { ...scope, networkId: "9" }), null);
  assert.equal(settleIntent(storage, operation, "clear", false), false);
  assert.equal(readIntent(storage, scope)?.key, operation.key);
});

test("assignment entry requires both permissions enforced by the server", async () => {
  const { canAssignPayroll } =
    await import("../src/features/payroll/payroll-assignment-model");
  const fields: Record<string, string[]> = {
    payroll_scheme_rules: [
      "scheme_id",
      "rule_id",
      "criterion_id",
      "sort_order",
      "branch_id",
    ],
    payroll_rules: ["rule_json"],
    motivation_schemes: ["name", "publication_state", "calculation_mode"],
    employee_motivation: [
      "employee_id",
      "branch_id",
      "scheme_id",
      "valid_from",
      "valid_to",
    ],
    employees: [],
    branches: [],
  };
  const schema = {
    modules: Object.entries(fields).map(([handle, names]) => ({
      handle,
      label: handle,
      writeMode: "config",
      fields: names.map((name) => ({ name, label: name, logical_type: "S" })),
    })),
    workflows: [{ code: "WF-41", title: "test", inputSchema: {} }],
    actor: {
      id: "1",
      networkId: "2",
      roles: [],
      branches: [],
      superuser: false,
    },
    permissions: {
      actions: ["WF-41"],
      editableModules: ["employee_motivation"],
    },
  };
  assert.equal(canAssignPayroll(schema), false);
  schema.permissions.actions.push("WF-24");
  assert.equal(canAssignPayroll(schema), true);
});

test("exception labels require a unique exact tenant alias and never expose an ID", async () => {
  const { resolveExceptionNames } =
    await import("../src/features/payroll/payroll-assignment-model");
  const names = [
    "source_system",
    "source_tenant",
    "entity_kind",
    "external_id",
    "target_module",
    "target_record_id",
  ];
  const schema = {
    modules: ["external_ids", "services"].map((handle) => ({
      handle,
      label: handle,
      writeMode: "technical",
      fields: (handle === "external_ids" ? names : ["name"]).map((name) => ({
        name,
        label: name,
        logical_type: "S",
      })),
    })),
    workflows: [],
    actor: {
      id: "1",
      networkId: "2",
      roles: [],
      branches: [],
      superuser: false,
    },
    permissions: { actions: [], editableModules: [] },
  };
  const choice = summarizeScheme(
    { ...scheme, source_tenant: "tenant" },
    [link],
    [rule],
    "4",
  )!;
  let aliases = [
    {
      source_system: "yclients",
      source_tenant: "tenant",
      entity_kind: "services",
      external_id: "22",
      target_module: "services",
      target_record_id: "42",
      recordID: "80",
      module: "external_ids",
      revision: 1,
    },
  ];
  const previous = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost");
    const data = url.pathname.endsWith("/services/42")
      ? record("services", "42", { name: "Тестовая услуга" })
      : { records: aliases, total: aliases.length, offset: 0, limit: 200 };
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    assert.deepEqual(
      await resolveExceptionNames(
        "2",
        choice,
        schema,
        new AbortController().signal,
      ),
      ["Тестовая услуга"],
    );
    aliases = [...aliases, { ...aliases[0], recordID: "81" }];
    assert.deepEqual(
      await resolveExceptionNames(
        "2",
        choice,
        schema,
        new AbortController().signal,
      ),
      [null],
    );
    aliases = [{ ...aliases[0], source_tenant: "different" }];
    assert.deepEqual(
      await resolveExceptionNames(
        "2",
        choice,
        schema,
        new AbortController().signal,
      ),
      [null],
    );
  } finally {
    globalThis.fetch = previous;
  }
});

test("unsupported calculation input stays visibly unconfirmed", () => {
  const data = structuredClone(rule.rule_json) as Record<string, unknown>;
  data.metadata = { unsupportedInputs: ["booking.createdRecordMinor"] };
  const result = summarizeScheme(
    scheme,
    [link],
    [{ ...rule, rule_json: data }],
    "4",
  )!;
  assert.equal(result.unconfirmed, true);
  assert.equal(result.bookingUnconfirmed, true);
  assert.equal(result.summary, "Услуги 15% · товары 5%");
});

test("unknown rule fields are not presented as confirmed conditions", () => {
  const data = {
    ...(rule.rule_json as Record<string, unknown>),
    unrecognizedCondition: true,
  };
  const result = summarizeScheme(
    scheme,
    [link],
    [{ ...rule, rule_json: data }],
    "4",
  )!;
  assert.equal(result.unconfirmed, true);
  assert.equal(result.complex, true);
  assert.equal(result.summary, null);
});

test("ambiguous rewards and repeated exceptions are unreadable", () => {
  const data = structuredClone(rule.rule_json) as {
    services: {
      defaultReward: Record<string, unknown>;
      exceptions: Record<string, unknown>[];
    };
  };
  data.services.defaultReward.amountMinor = "0";
  assert.equal(
    summarizeScheme(scheme, [link], [{ ...rule, rule_json: data }], "4")
      ?.summary,
    null,
  );
  delete data.services.defaultReward.amountMinor;
  data.services.exceptions.push(structuredClone(data.services.exceptions[0]));
  assert.equal(
    summarizeScheme(scheme, [link], [{ ...rule, rule_json: data }], "4")
      ?.summary,
    null,
  );
});
