import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import {
  canonical,
  prepareIntent,
  readIntent,
  unknownOutcome,
  type IntentStorage,
} from "@/features/commands/intent";
import {
  buildCorrectionRequest,
  confirmedCorrectionResult,
  correctionDraft,
  correctionIntentScope,
  effectiveLegacyValues,
  matchesLegacySelection,
  validCorrectionRequest,
} from "./legacy-visit-correction";

const source = (): RecordData => ({
  recordID: "101",
  module: "legacy_visits",
  revision: 4,
  network_id: "10",
  branch_id: "20",
  starts_at_local: "2026-09-14T12:30:00",
  visit_date_local: "2026-09-14",
  client_name: "Исходное имя",
  employee_name: "Исходный специалист",
  status: "Источник",
  services_json: [{ service_name: "Исходная услуга", price: "1000" }],
  source_visit_json: { original: true },
  client_candidate_id: "301",
  operator_correction_json: {},
});

function storage(): IntentStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

test("effective source values do not promote a client candidate or mutate provenance", () => {
  const record = source();
  const original = structuredClone(record);
  const effective = effectiveLegacyValues(record);
  assert.equal(effective.clientId, "");
  assert.equal(effective.clientName, "Исходное имя");
  assert.deepEqual(effective.serviceNames, ["Исходная услуга"]);
  assert.deepEqual(record, original);
  record.operator_correction_json = {
    clientName: "Уточнённое имя",
    clientId: "302",
    serviceNames: ["Уточнённая услуга"],
  };
  record.effective_client_name = "Уточнённое имя";
  record.effective_client_id = "302";
  record.effective_service_names = ["Уточнённая услуга"];
  assert.equal(effectiveLegacyValues(record).clientId, "302");
  assert.equal(record.client_candidate_id, "301");
  assert.deepEqual(record.source_visit_json, { original: true });
});

test("patch changes only edited fields and null removes an existing override", () => {
  const record = source();
  record.operator_correction_json = {
    employeeName: "Исходный специалист",
    status: "Уточнённый статус",
    serviceNames: ["Уточнённая услуга"],
  };
  record.effective_employee_name = "Исходный специалист";
  record.effective_status = "Уточнённый статус";
  record.effective_service_names = ["Уточнённая услуга"];
  const draft = correctionDraft(record);
  draft.reason = "Проверено оператором";
  draft.values.clientName = "Новое имя";
  draft.overridden.clientName = true;
  draft.overridden.status = false;
  const built = buildCorrectionRequest(record, draft, "10");
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request?.patch, {
    clientName: "Новое имя",
    status: null,
  });
  assert.deepEqual(record.operator_correction_json, {
    employeeName: "Исходный специалист",
    status: "Уточнённый статус",
    serviceNames: ["Уточнённая услуга"],
  });
});

test("local time, reason and service labels are validated before WF-34", () => {
  const record = source();
  const draft = correctionDraft(record);
  draft.values.startsAtLocal = "2026-02-30T12:30";
  draft.overridden.startsAtLocal = true;
  draft.values.serviceNames = "Первая\nВторая";
  draft.overridden.serviceNames = true;
  let result = buildCorrectionRequest(record, draft, "10");
  assert.ok(result.errors.startsAtLocal);
  assert.ok(result.errors.reason);
  draft.values.startsAtLocal = "2026-09-15T14:45";
  draft.reason = " Исправление по сверке ";
  result = buildCorrectionRequest(record, draft, "10");
  assert.deepEqual(result.request?.patch, {
    startsAtLocal: "2026-09-15T14:45:00",
    serviceNames: ["Первая", "Вторая"],
  });
  assert.equal(result.request?.reason, "Исправление по сверке");
  assert.equal(
    validCorrectionRequest(
      result.request as Record<string, unknown>,
      "10",
      "101",
    ),
    true,
  );
  assert.equal(
    validCorrectionRequest(
      { ...result.request, legacyVisitId: "102" },
      "10",
      "101",
    ),
    false,
  );
});

test("unknown outcome retries exact key and body only in the same user/network/branch/record", () => {
  const record = source();
  const draft = correctionDraft(record);
  draft.values.note = "Уточнено";
  draft.overridden.note = true;
  draft.reason = "По сверке";
  const request = buildCorrectionRequest(record, draft, "10").request!;
  const scope = correctionIntentScope("user-a", "10", "20", "101");
  const first = prepareIntent(
    scope,
    request as unknown as Record<string, unknown>,
    null,
    "fixed-operation-key",
  );
  const store = storage();
  store.setItem(
    `epilaniya:intent:v1:${scope.userId}:${scope.networkId}:${scope.code}`,
    JSON.stringify(first),
  );
  const restored = readIntent(store, scope, (stored) =>
    validCorrectionRequest(stored, "10", "101"),
  );
  assert.ok(restored);
  const retry = prepareIntent(scope, restored.request, restored, "another-key");
  assert.equal(retry.key, first.key);
  assert.equal(canonical(retry.request), canonical(first.request));
  assert.throws(() =>
    prepareIntent(scope, { ...request, reason: "Изменено" }, restored),
  );
  for (const other of [
    correctionIntentScope("user-b", "10", "20", "101"),
    correctionIntentScope("user-a", "11", "20", "101"),
    correctionIntentScope("user-a", "10", "21", "101"),
    correctionIntentScope("user-a", "10", "20", "102"),
  ])
    assert.equal(readIntent(store, other), null);
});

test("revision conflict is definite; late or mismatched results cannot update another selection", () => {
  assert.equal(
    unknownOutcome(new ApiError(409, "REVISION_CONFLICT", "Conflict")),
    false,
  );
  assert.equal(
    unknownOutcome(new ApiError(502, "INVALID_RESPONSE", "Unknown")),
    true,
  );
  const updated = { ...source(), revision: 5, effective_note: "Сохранено" };
  const outcome = {
    ok: true,
    workflow: "WF-34",
    result: { legacyVisit: updated },
  };
  assert.equal(
    confirmedCorrectionResult(outcome, "101", 4, "20", "10")?.revision,
    5,
  );
  assert.equal(confirmedCorrectionResult(outcome, "102", 4, "20", "10"), null);
  assert.equal(confirmedCorrectionResult(outcome, "101", 5, "20", "10"), null);
  assert.equal(confirmedCorrectionResult(outcome, "101", 4, "21", "10"), null);
  assert.equal(confirmedCorrectionResult(outcome, "101", 4, "20", "11"), null);
  assert.equal(
    matchesLegacySelection(
      { scope: "old-day", record: source() },
      "old-day",
      "101",
      4,
    ),
    true,
  );
  assert.equal(
    matchesLegacySelection(
      { scope: "new-day", record: source() },
      "old-day",
      "101",
      4,
    ),
    false,
  );
  assert.equal(
    matchesLegacySelection(
      { scope: "old-day", record: updated },
      "old-day",
      "101",
      4,
    ),
    false,
  );
});
