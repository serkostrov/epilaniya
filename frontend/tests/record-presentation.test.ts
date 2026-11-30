import assert from "node:assert/strict";
import test from "node:test";
import type { ModuleDefinition } from "../src/lib/types";
import {
  presentationActionVisibility,
  presentationActionLabel,
  presentationFieldVisibility,
  presentationFieldAvailable,
  presentationFieldValueVisibility,
  presentationResultValue,
  presentationModuleLabel,
  presentationSourceLabel,
} from "../src/features/records/presentation";
import { recordFormSchema } from "../src/features/records/record-editor";

test("ordinary records omit import tracking while retaining business references and snapshots", () => {
  for (const handle of ["leads", "visits", "legacy_visits", "retail_items"]) {
    for (const name of [
      "source_system",
      "source_tenant",
      "source_record_id",
      "source_file_sha256",
      "source_row_start",
      "source_row_end",
      "source_row_sha256",
      "source_csv_record_ordinal",
      "source_key",
      "source_legacy_visit_id",
      "source_content_hash",
      "source_visit_json",
      "source_snapshot_json",
      "affects_client_balance",
      "source_pipeline",
      "source_stage",
      "source_channel_raw",
      "source_company_yclients_id",
      "source_created_at_local",
      "source_updated_at_local",
      "source_category_id",
      "content_hash",
      "logical_candidate_key",
      "client_source_key",
      "review_state",
      "operator_correction_json",
      "import_run_id",
    ])
      assert.equal(
        presentationFieldVisibility({ handle }, { name, read_only: true }),
        false,
        `${handle}.${name}`,
      );
    for (const name of [
      "source_id",
      "first_source_id",
      "source_planned_budget_minor",
      "client_name_snapshot",
      "employee_name_snapshot",
      "name_snapshot",
      "starts_at",
      "note",
      "counterparty_name",
    ])
      assert.equal(
        presentationFieldVisibility({ handle }, { name }),
        true,
        name,
      );
  }
});

test("visit cards retain nullable business fields when the API omits null keys", () => {
  const record = {
    module: "visits",
    recordID: "1",
    revision: 1,
    client_name_snapshot: "Анна",
  };
  for (const name of [
    "client_id",
    "employee_id",
    "ends_at",
    "duration_minutes",
  ])
    assert.equal(
      presentationFieldAvailable({ handle: "visits" }, { name }, record),
      true,
    );
  assert.equal(
    presentationFieldAvailable({ handle: "clients" }, { name: "note" }, record),
    false,
  );
});

test("financial fact links and integration settings remain available", () => {
  for (const handle of [
    "accounting_entries",
    "attribution_entries",
    "payroll_lines",
  ])
    for (const name of ["source_entity", "source_record_id"])
      assert.equal(
        presentationFieldVisibility({ handle }, { name, read_only: true }),
        true,
      );
  assert.equal(
    presentationFieldVisibility(
      { handle: "source_aliases" },
      { name: "source_system" },
    ),
    true,
  );
  assert.equal(
    presentationFieldVisibility(
      { handle: "external_ids" },
      { name: "source_tenant" },
      "settings",
    ),
    true,
  );
  assert.equal(
    presentationFieldVisibility(
      { handle: "leads" },
      { name: "source_file_sha256", read_only: true },
      "settings",
    ),
    false,
  );
});

test("forms never require hidden import fields, and editable technical settings stay in the request schema", () => {
  const module: ModuleDefinition = {
    handle: "external_ids",
    label: "Связи",
    writeMode: "config",
    fields: [
      {
        name: "source_system",
        label: "Система",
        logical_type: "S",
        required: true,
      },
      { name: "name", label: "Название", logical_type: "S", required: true },
      {
        name: "content_hash",
        label: "Хеш",
        logical_type: "S",
        read_only: true,
      },
    ],
  };
  const ordinary = recordFormSchema(module, true);
  assert.deepEqual(Object.keys(ordinary.properties ?? {}), ["name"]);
  assert.deepEqual(ordinary.required, ["name"]);
  const settings = recordFormSchema(module, true, "settings");
  assert.deepEqual(Object.keys(settings.properties ?? {}), [
    "source_system",
    "name",
  ]);
  assert.deepEqual(settings.required, ["source_system", "name"]);
});

test("presentation labels leave real customer text and business source IDs untouched", () => {
  assert.equal(presentationSourceLabel("source_system", "yclients"), "Импорт");
  assert.equal(
    presentationSourceLabel("source_system", " YCLIENTS "),
    "Импорт",
  );
  assert.equal(presentationSourceLabel("source_id", "yclients"), "yclients");
  assert.equal(
    presentationSourceLabel("full_name", "YCLIENTS — название клиента"),
    "YCLIENTS — название клиента",
  );
  assert.equal(
    presentationModuleLabel({
      handle: "legacy_visits",
      label: "Записи YCLIENTS",
    }),
    "Записи",
  );
  assert.equal(
    presentationModuleLabel({ handle: "services", label: "Услуги" }),
    "Услуги",
  );
});

test("API technical labels and import origin stay out of business cards while marketing values survive", () => {
  assert.equal(presentationFieldValueVisibility("origin", "import"), false);
  for (const origin of ["admin", "widget", "integration"])
    assert.equal(presentationFieldValueVisibility("origin", origin), true);
  assert.equal(presentationFieldValueVisibility("source_id", "import"), true);
  assert.equal(
    presentationActionLabel({
      code: "WF-34",
      label: "Скорректировать запись YCLIENTS",
    }),
    "Изменить запись",
  );
  assert.equal(
    presentationActionLabel({
      code: "WF-36",
      label: "Дополнить товары YCLIENTS",
    }),
    "Дополнить реквизиты товаров",
  );
  assert.equal(
    presentationActionLabel({ code: "WF-16", label: "Сопоставить источник" }),
    "Сопоставить источник",
  );
});

test("internal import actions are absent from generic action buttons", () => {
  for (const code of ["WF-27", "WF-34", "WF-35", "WF-36", "WF-37", "WF-38"])
    assert.equal(presentationActionVisibility(code), false);
  for (const code of ["WF-01", "WF-04", "WF-05", "WF-24", "WF-29", "WF-33"])
    assert.equal(presentationActionVisibility(code), true);
});

test("expanded action results omit record provenance without changing receipts or financial references", () => {
  const input = {
    previewHash: "proof",
    visit: {
      module: "visits",
      recordID: "1",
      source_system: "yclients",
      source_snapshot_json: { private: true },
      origin: "import",
      note: "YCLIENTS — пользовательская заметка",
      client_name_snapshot: "Мария",
    },
    entries: [
      {
        module: "accounting_entries",
        recordID: "2",
        source_record_id: "3",
        amount_minor: "100",
      },
    ],
  };
  const shown = presentationResultValue(input) as typeof input;
  assert.equal(shown.previewHash, "proof");
  assert.equal(shown.visit.source_system, undefined);
  assert.equal(shown.visit.source_snapshot_json, undefined);
  assert.equal(shown.visit.origin, undefined);
  assert.equal(shown.visit.note, input.visit.note);
  assert.equal(shown.visit.client_name_snapshot, "Мария");
  assert.equal(shown.entries[0].source_record_id, "3");
  assert.equal(input.visit.source_system, "yclients");
});
