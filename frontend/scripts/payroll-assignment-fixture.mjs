import { chromium } from "@playwright/test";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
const directory = new URL("../../../artifacts/", import.meta.url).pathname;
await mkdir(directory, { recursive: true });
const rec = (module, recordID, data = {}) => ({
  module,
  recordID,
  revision: 1,
  network_id: "100",
  ...data,
});
const fields = {
  employees: ["full_name"],
  branches: ["name"],
  employee_motivation: [
    "employee_id",
    "branch_id",
    "scheme_id",
    "valid_from",
    "valid_to",
  ],
  motivation_schemes: [
    "name",
    "publication_state",
    "calculation_mode",
    "effective_from",
  ],
  payroll_scheme_rules: [
    "scheme_id",
    "rule_id",
    "criterion_id",
    "sort_order",
    "branch_id",
  ],
  payroll_rules: ["rule_json"],
  external_ids: [
    "source_system",
    "source_tenant",
    "entity_kind",
    "external_id",
    "target_module",
    "target_record_id",
  ],
  services: ["name"],
};
const modules = Object.entries(fields).map(([handle, names]) => ({
  handle,
  label: handle,
  writeMode: "config",
  fields: names.map((name) => ({ name, label: name, logical_type: "S" })),
}));
const schema = {
  modules,
  workflows: [
    {
      code: "WF-41",
      title: "Тест",
      inputSchema: WORKFLOW_INPUT_SCHEMAS["WF-41"],
    },
  ],
  actor: {
    id: "901",
    networkId: "100",
    roles: [],
    branches: ["102"],
    superuser: true,
  },
  permissions: {
    actions: ["WF-41", "WF-24"],
    editableModules: ["employee_motivation"],
    readableModules: Object.keys(fields),
  },
};
const zero = { type: "fixed", amountMinor: "0" };
const rule = {
  format: "yclients_v1",
  roundingPolicy: "half_up_per_fact",
  roundingVersion: "minor-per-fact-half-up-v1",
  salary: {
    fixedMinor: "0",
    unit: "day",
    minimumMinor: "0",
    minimumUnit: "day",
  },
  services: {
    defaultReward: { type: "percentage", rateBps: "1500" },
    exceptions: [
      {
        categoryId: "21",
        itemId: "22",
        reward: { type: "percentage", rateBps: "2200" },
      },
      {
        categoryId: "21",
        itemId: "23",
        reward: { type: "percentage", rateBps: "4000" },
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
    costBeforeDiscount: true,
    serviceVat: false,
    goodsVat: false,
  },
  group: { perAttendedClient: false, attendedReward: zero, emptyReward: zero },
  booking: {
    createdRecordMinor: "0",
    createdServiceReward: zero,
    onlineAttendedServiceReward: zero,
  },
  turnover: { rateBps: "0" },
  promotionReward: zero,
  metadata: { unsupportedInputs: [] },
};
const rows = {
  branches: [
    rec("branches", "102", {
      name: "Тестовый филиал",
      timezone: "Europe/Moscow",
    }),
  ],
  employees: [rec("employees", "103", { full_name: "Тестовый сотрудник" })],
  employee_motivation: [],
  motivation_schemes: [
    rec("motivation_schemes", "104", {
      name: "Тестовая схема",
      source_tenant: "synthetic-tenant",
      publication_state: "published",
      calculation_mode: "yclients_v1",
      effective_from: "2026-01-01T00:00:00Z",
    }),
  ],
  payroll_scheme_rules: [
    rec("payroll_scheme_rules", "105", {
      scheme_id: "104",
      rule_id: "106",
      branch_id: "102",
      sort_order: "0",
    }),
  ],
  payroll_rules: [
    rec("payroll_rules", "106", {
      publication_state: "published",
      rule_json: rule,
    }),
  ],
  services: [
    rec("services", "201", { name: "Тестовая услуга А" }),
    rec("services", "202", { name: "Тестовая услуга Б" }),
  ],
  external_ids: [
    rec("external_ids", "301", {
      source_system: "yclients",
      source_tenant: "synthetic-tenant",
      entity_kind: "services",
      external_id: "22",
      target_module: "services",
      target_record_id: "201",
    }),
    rec("external_ids", "302", {
      source_system: "yclients",
      source_tenant: "synthetic-tenant",
      entity_kind: "services",
      external_id: "23",
      target_module: "services",
      target_record_id: "202",
    }),
  ],
};

export { chromium, assert, directory, rec, schema, rows };
