import test from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import type { JsonSchema } from "../src/lib/types";
import {
  buildRequest,
  effectiveSchema,
  localToInstant,
  mergeRefreshedDraft,
  requestToDraft,
  validStoredRequest,
  visibleField,
  type Draft,
} from "../src/features/commands/schema-model";
import {
  canonical,
  clearIntent,
  intentStorageKey,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
} from "../src/features/commands/intent";
import {
  continuationRequest,
  formatResultValue,
  resultMoneyContext,
} from "../src/features/commands/result-model";
import { initialRequest } from "../src/features/commands/catalog";

const schemas = WORKFLOW_INPUT_SCHEMAS as unknown as Record<string, JsonSchema>;
const date = "2026-09-11T10:00:00Z",
  period = { periodFrom: "2026-09-01", periodTo: "2026-09-30" };
const samples: Record<string, Draft> = {
  "WF-01": {
    fullName: "Тестовый клиент",
    contacts: [{ kind: "phone", value: "+79991112233", primary: true }],
    personalDiscountBps: "1250",
  },
  "WF-02": { clientId: "2", branchId: "3", sourceId: "4" },
  "WF-03": { leadId: "2", stateId: "3", expectedRevision: 4 },
  "WF-04": {
    clientId: "2",
    sourceId: "6",
    branchId: "3",
    employeeId: "4",
    startsAt: date,
    items: [{ serviceId: "5" }],
  },
  "WF-05": {
    visitId: "2",
    mode: "cancel",
    stateId: "3",
    reason: "По просьбе клиента",
  },
  "WF-06": { visitId: "2", stateId: "3" },
  "WF-07": {
    clientId: "2",
    sourceId: "6",
    branchId: "3",
    employeeId: "4",
    startsAtList: [date],
    items: [{ serviceId: "5" }],
  },
  "WF-08": {
    clientId: "2",
    branchId: "3",
    sellerId: "4",
    sourceId: "5",
    items: [
      { kind: "service", serviceId: "6", quantity: "1.5", discountBps: "1500" },
    ],
  },
  "WF-09": {
    clientId: "2",
    cashAccountId: "3",
    categoryId: "4",
    amountMinor: "999999999999999",
  },
  "WF-10": {
    productId: "2",
    mode: "restore",
    movementId: "3",
    reason: "Исправление",
  },
  "WF-11": {
    saleId: "2",
    items: [{ saleItemId: "3", quantity: "1" }],
    reason: "Возврат",
  },
  "WF-12": { clientId: "2" },
  "WF-13": { clientId: "2" },
  "WF-14": {
    entityKind: "clients",
    recordId: "2",
    actionCode: "refresh_metrics",
    dueAt: date,
  },
  "WF-15": { limit: 20 },
  "WF-16": {
    sourceSystem: "test",
    rawKey: "источник",
    channelId: "2",
    reason: "Уточнение",
  },
  "WF-17": { action: "check", connectionId: "2" },
  "WF-18": {
    mode: "message",
    branchId: "2",
    connectionId: "3",
    clientId: "4",
    contactId: "5",
    threadId: "6",
    text: "Тест",
  },
  "WF-19": {
    branchId: "2",
    connectionId: "3",
    clientId: "4",
    saleId: "5",
    purpose: "existing_product",
    amountMinor: "120000",
    currency: "RUB",
  },
  "WF-20": { eventId: "2" },
  "WF-21": { callId: "2", connectionId: "3" },
  "WF-22": { mode: "calculate", ...period, employeeIds: ["2"] },
  "WF-23": { periodId: "2", runId: "3", confirmScope: true },
  "WF-24": {
    module: "accounting_policies",
    recordId: "2",
    effectiveFrom: date,
  },
  "WF-25": {
    mode: "preview",
    family: "accounting",
    ...period,
    oldPolicyId: "2",
    newPolicyId: "3",
  },
  "WF-26": { mode: "scan" },
  "WF-27": {
    mode: "preview",
    sourceSystem: "test",
    sourceTenant: "test-tenant",
    sourceFileIds: ["2"],
    checksums: { test: "hash" },
    mappingVersion: "test-v1",
    records: [
      {
        module: "clients",
        externalId: "test-client",
        data: { full_name: "Тестовый клиент", active: true },
      },
    ],
  },
  "WF-28": { ...period, branchIds: ["2"] },
  "WF-29": {
    employeeId: "2",
    userId: "3",
    branches: [
      { branchId: "4", validFrom: "2026-09-01", canReceiveVisits: true },
    ],
  },
  "WF-30": {
    mode: "expense",
    cashAccountId: "2",
    categoryId: "3",
    amountMinor: "105050",
  },
  "WF-31": { ...period, policyId: "2", mode: "preview" },
  "WF-32": { ...period, policyIds: ["2"], basis: "sales", mode: "preview" },
  "WF-33": {
    ...period,
    metricIds: ["2"],
    attributionRunId: "3",
    policyId: "4",
  },
};
test("all 33 canonical workflows round-trip through typed form values and Ajv 2020", () => {
  assert.equal(Object.keys(samples).length, 33);
  for (const [code, sample] of Object.entries(samples)) {
    const request = { networkId: "1", ...sample },
      draft = requestToDraft(schemas[code], request, "Europe/Moscow", code);
    const built = buildRequest(schemas[code], draft, "Europe/Moscow", code);
    assert.deepEqual(
      built.errors,
      {},
      `${code}: ${JSON.stringify(built.errors)}`,
    );
    assert.equal(canonical(built.request), canonical(request), code);
  }
});
test("amounts and percentages remain exact and invalid decimals cannot submit", () => {
  const request = { networkId: "1", ...samples["WF-09"] },
    draft = requestToDraft(schemas["WF-09"], request, "UTC", "WF-09");
  assert.equal(draft.amountMinor, "9999999999999.99");
  assert.equal(
    buildRequest(
      schemas["WF-09"],
      { ...draft, amountMinor: "1 234,56" },
      "UTC",
      "WF-09",
    ).request.amountMinor,
    "123456",
  );
  for (const amount of ["1.001", "1e4", "-1", "10000000000000"])
    assert.ok(
      buildRequest(
        schemas["WF-09"],
        { ...draft, amountMinor: amount },
        "UTC",
        "WF-09",
      ).errors.amountMinor,
    );
  assert.ok(
    buildRequest(
      schemas["WF-01"],
      { networkId: "1", fullName: "Тест", personalDiscountBps: "100.01" },
      "UTC",
      "WF-01",
    ).errors.personalDiscountBps,
  );
});
test("time conversion uses the branch zone and rejects DST gaps and ambiguous times", () => {
  assert.equal(localToInstant("2026-09-11T13:00:00", "Europe/Moscow"), date);
  assert.throws(
    () => localToInstant("2026-03-29T02:30", "Europe/Berlin"),
    /не существует или неоднозначно/,
  );
  assert.throws(
    () => localToInstant("2026-10-25T02:30", "Europe/Berlin"),
    /не существует или неоднозначно/,
  );
});
test("conditional fields follow mode, item kind, import module and confirmation requirements", () => {
  const visit = effectiveSchema(schemas["WF-04"], {});
  assert.ok(visit.required?.includes("clientId"));
  assert.equal(visibleField("endsAt", "WF-04", {}), true);
  const withEnd = buildRequest(
    schemas["WF-04"],
    {
      networkId: "1",
      ...samples["WF-04"],
      startsAt: "2026-09-11T10:00",
      endsAt: "2026-09-11T11:00",
    },
    "UTC",
    "WF-04",
  );
  assert.deepEqual(withEnd.errors, {});
  assert.equal(withEnd.request.endsAt, "2026-09-11T11:00:00Z");
  assert.equal(
    visibleField("items", "WF-04", { mode: "work_interval" }),
    false,
  );
  const interval = buildRequest(
    schemas["WF-04"],
    {
      networkId: "1",
      mode: "work_interval",
      branchId: "2",
      employeeId: "3",
      startsAt: "2026-09-11T10:00",
      endsAt: "2026-09-11T11:00",
      kind: "work",
      items: [{ serviceId: "4" }],
    },
    "UTC",
    "WF-04",
  );
  assert.deepEqual(interval.errors, {});
  assert.equal(interval.request.items, undefined);
  const sale = buildRequest(
    schemas["WF-08"],
    {
      networkId: "1",
      ...samples["WF-08"],
      items: [{ kind: "retail", serviceId: "6", retailItemId: "7" }],
    },
    "UTC",
    "WF-08",
  );
  assert.deepEqual(sale.errors, {});
  assert.equal((sale.request.items as Draft[])[0].serviceId, undefined);
  const apply = { networkId: "1", ...samples["WF-27"], mode: "apply" };
  const rejected = buildRequest(schemas["WF-27"], apply, "UTC", "WF-27");
  assert.ok(rejected.errors.confirm);
  assert.ok(rejected.errors.previewHash);
  assert.ok(rejected.errors.backupReference);
  const valid = buildRequest(
    schemas["WF-27"],
    {
      ...apply,
      previewHash: "proof",
      confirm: true,
      backupReference: "backup",
    },
    "UTC",
    "WF-27",
  );
  assert.deepEqual(valid.errors, {});
});
test("incomplete selected modes show their own errors, never confirmation errors from inactive alternatives", () => {
  const sale = buildRequest(
    schemas["WF-08"],
    { networkId: "1", ...samples["WF-08"], items: [{ kind: "service" }] },
    "UTC",
    "WF-08",
  );
  assert.equal(sale.errors["items.0.kind"], undefined);
  assert.ok(sale.errors["items.0.serviceId"]);
  assert.equal(sale.errors["items.0.retailItemId"], undefined);
  const attendance = buildRequest(
    schemas["WF-22"],
    { networkId: "1", mode: "record_attendance" },
    "UTC",
    "WF-22",
  );
  assert.equal(attendance.errors.mode, undefined);
  assert.ok(attendance.errors.workDate);
  assert.equal(attendance.errors.periodFrom, undefined);
  const preview = buildRequest(
    schemas["WF-25"],
    { networkId: "1", mode: "preview", family: "accounting" },
    "UTC",
    "WF-25",
  );
  assert.equal(preview.errors.mode, undefined);
  assert.ok(preview.errors.oldPolicyId);
  assert.ok(preview.errors.periodFrom);
  assert.equal(preview.errors.previewRunId, undefined);
  const merge = buildRequest(
    schemas["WF-26"],
    { networkId: "1", mode: "merge", confirm: false },
    "UTC",
    "WF-26",
  );
  assert.equal(merge.errors.mode, undefined);
  assert.equal(merge.errors.confirm, "Подтвердите действие");
  assert.ok(merge.errors.caseId);
  const invalid = buildRequest(
    schemas["WF-22"],
    { networkId: "1", mode: "unknown" },
    "UTC",
    "WF-22",
  );
  assert.equal(invalid.errors.mode, "Выберите значение из списка");
  const imported = buildRequest(
    schemas["WF-27"],
    {
      networkId: "1",
      ...samples["WF-27"],
      mode: "apply",
      confirm: true,
      previewHash: "proof",
      backupReference: "backup",
      records: [
        {
          module: "clients",
          externalId: "client",
          data: { full_name: "Клиент" },
        },
      ],
    },
    "UTC",
    "WF-27",
  );
  assert.equal(imported.errors["records.0.module"], undefined);
  assert.ok(imported.errors["records.0.data.active"]);
  assert.equal(imported.errors["records.0.data.code"], undefined);
  const mutualExclusion = buildRequest(
    schemas["WF-04"],
    {
      networkId: "1",
      mode: "work_interval",
      branchId: "2",
      startsAt: "2026-09-11T10:00",
      endsAt: "2026-09-11T11:00",
      kind: "work",
      employeeId: "3",
      resourceId: "4",
    },
    "UTC",
    "WF-04",
  );
  assert.ok(
    Object.keys(mutualExclusion.errors).length,
    "Canonical oneOf constraints remain mandatory",
  );
});
test("result money follows declared fields and reconciliation units without relabeling counts or IDs", () => {
  const context = resultMoneyContext({
    code: "RECEIVABLE_BALANCE_MISMATCH",
    entity: "receivables",
  });
  assert.equal(context, true);
  assert.equal(formatResultValue("expected", "120000", context), "1 200,00 ₽");
  assert.equal(formatResultValue("actual", "115000", context), "1 150,00 ₽");
  assert.equal(formatResultValue("delta", "-5000", true), "-50,00 ₽");
  assert.equal(
    formatResultValue("balance_minor", "999999999999999"),
    "9 999 999 999 999,99 ₽",
  );
  assert.equal(formatResultValue("count", "120000", context), "120000");
  assert.equal(formatResultValue("id", "115000", context), "115000");
  assert.equal(formatResultValue("state", "succeeded", context), "Завершено");
  const quantity = resultMoneyContext({ code: "PRODUCT_BALANCE_MISMATCH" });
  assert.equal(quantity, false);
  assert.equal(formatResultValue("expected", "120000", quantity), "120000");
  assert.equal(resultMoneyContext({ unit_kind: "quantity" }, true), false);
  assert.equal(
    formatResultValue(
      "value",
      "115000",
      resultMoneyContext({ format: "money" }),
    ),
    "1 150,00 ₽",
  );
});
test("stored intents recover the same key/body; unknown results cannot be edited", () => {
  const values = new Map<string, string>(),
    storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
  const scope = { userId: "1", networkId: "2", code: "WF-09" },
    request = { networkId: "2", amountMinor: "100" };
  const intent = prepareIntent(scope, request, null, "operation-1234");
  persistIntent(storage, intent);
  const restored = readIntent(storage, scope)!;
  assert.equal(restored.key, "operation-1234");
  assert.deepEqual(
    prepareIntent(scope, { amountMinor: "100", networkId: "2" }, restored),
    restored,
  );
  assert.throws(
    () => prepareIntent(scope, { ...request, amountMinor: "200" }, restored),
    /Итог предыдущего запроса неизвестен/,
  );
  assert.equal(
    prepareIntent(
      scope,
      { ...request, amountMinor: "200" },
      { ...restored, state: "rejected" },
      "operation-new",
    ).key,
    "operation-new",
  );
  assert.equal(readIntent(storage, { ...scope, userId: "3" }), null);
  clearIntent(storage, scope);
  assert.equal(readIntent(storage, scope), null);
  storage.setItem(intentStorageKey(scope), "bad");
  assert.throws(() => readIntent(storage, scope), /журнале/);
  clearIntent(storage, scope);
  assert.throws(
    () =>
      persistIntent(
        {
          ...storage,
          setItem() {
            throw new Error("quota");
          },
        },
        intent,
      ),
    /хранилище/,
  );
  assert.equal(unknownOutcome({ status: 502 }), true);
  assert.equal(unknownOutcome({ status: 0 }), true);
  assert.equal(
    unknownOutcome({ status: 409, code: "REVISION_CONFLICT" }),
    false,
  );
});

test("stored wire requests are checked before retry without coercing or replacing them", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const scope = { userId: "1", networkId: "2", code: "WF-03" };
  const request = {
    networkId: "2",
    leadId: "3",
    stateId: "4",
    expectedRevision: 1,
  };
  const intent = prepareIntent(scope, request, null, "stored-transition-key");
  const validate = (body: Draft) => validStoredRequest(schemas["WF-03"], body);
  persistIntent(storage, intent);
  assert.deepEqual(readIntent(storage, scope, validate), intent);
  assert.throws(
    () =>
      persistIntent(storage, {
        ...intent,
        request: { ...request, expectedRevision: "1" },
      }),
    /другая незавершённая операция/,
  );
  assert.deepEqual(readIntent(storage, scope, validate), intent);
  // Corrupt the persisted fixture directly; the production writer must reject this overwrite.
  storage.setItem(
    intentStorageKey(scope),
    JSON.stringify({
      ...intent,
      request: { ...request, expectedRevision: "1" },
    }),
  );
  assert.throws(() => readIntent(storage, scope, validate), /журнале/);
  storage.setItem(
    intentStorageKey(scope),
    JSON.stringify({
      ...intent,
      request: { networkId: "2", stateId: "4" },
    }),
  );
  assert.throws(() => readIntent(storage, scope, validate), /журнале/);
  assert.deepEqual(
    JSON.parse(storage.getItem(intentStorageKey(scope))!).request,
    { networkId: "2", stateId: "4" },
  );
});
test("native workflow denial rejects an intent; execution uncertainty keeps it immutable", () => {
  const scope = { userId: "1", networkId: "2", code: "WF-13" },
    request = { networkId: "2", clientId: "3" },
    initial = prepareIntent(scope, request, null, "operation-known");

  assert.equal(
    unknownOutcome({ status: 403, code: "WORKFLOW_FORBIDDEN" }),
    false,
  );
  const rejected = { ...initial, state: "rejected" as const };
  assert.equal(rejected.state, "rejected");
  const changedAfterRejection = prepareIntent(
    scope,
    { ...request, clientId: "4" },
    rejected,
    "operation-new",
  );
  assert.equal(changedAfterRejection.key, "operation-new");
  assert.equal(changedAfterRejection.state, "unknown");
  assert.equal(changedAfterRejection.request.clientId, "4");

  for (const [error, key] of [
    [{ status: 422, code: "WORKFLOW_EXECUTION_FAILED" }, "operation-422"],
    [{ status: 503, code: "WORKFLOW_EXECUTION_FAILED" }, "operation-503"],
    [{ status: 502, code: "WORKFLOW_RESULT_MISSING" }, "operation-missing"],
    [{ status: 502, code: "WORKFLOW_RESULT_INVALID" }, "operation-invalid"],
  ] as const) {
    assert.equal(unknownOutcome(error), true, JSON.stringify(error));
    const uncertain = prepareIntent(scope, request, null, key);
    assert.equal(uncertain.state, "unknown");
    assert.deepEqual(
      prepareIntent(scope, { ...request }, uncertain, "operation-other"),
      uncertain,
      JSON.stringify(error),
    );
    assert.throws(
      () =>
        prepareIntent(
          scope,
          { ...request, clientId: "4" },
          uncertain,
          "operation-other",
        ),
      /Итог предыдущего запроса неизвестен/,
      JSON.stringify(error),
    );
  }
});
test("preview continuation uses actual server proof and never confirms destructive operations", () => {
  assert.deepEqual(
    continuationRequest(
      "WF-25",
      { networkId: "1", mode: "preview" },
      { run: { recordID: "9", source_watermark: "proof" } },
    ),
    {
      networkId: "1",
      mode: "activate",
      previewRunId: "9",
      expectedWatermark: "proof",
    },
  );
  const merge = continuationRequest(
    "WF-26",
    { networkId: "1", mode: "preview" },
    { caseId: "2", canonicalClientId: "3", previewHash: "exact" },
  )!;
  assert.equal(merge.previewHash, "exact");
  assert.equal(merge.confirm, undefined);
  assert.equal(
    continuationRequest(
      "WF-27",
      { networkId: "1", mode: "preview" },
      { previewHash: "proof", issues: ["invalid"] },
    ),
    null,
  );
  const apply = continuationRequest(
    "WF-27",
    { networkId: "1", mode: "preview", records: [] },
    { previewHash: "proof", issues: [] },
  )!;
  assert.equal(apply.confirm, undefined);
  assert.equal(apply.backupReference, undefined);
});
test("refresh after a revision conflict preserves edited fields and adopts untouched concurrent changes", () => {
  assert.deepEqual(
    mergeRefreshedDraft(
      { name: "Моё изменение", phone: "старый телефон", note: "" },
      { name: "Чужое имя", phone: "новый телефон", note: "Чужая заметка" },
      new Set(["name", "note"]),
    ),
    { name: "Моё изменение", phone: "новый телефон", note: "" },
  );
});
test("editing an existing client does not require or submit a blank contact and can clear a note", () => {
  const initial = initialRequest("WF-01", "1", "", {
    clientId: "2",
    fullName: "Новое имя",
    note: "",
    expectedRevision: 3,
  });
  assert.equal(initial.contacts, undefined);
  const draft = requestToDraft(
    schemas["WF-01"],
    initial,
    "Europe/Moscow",
    "WF-01",
  );
  const result = buildRequest(
    schemas["WF-01"],
    draft,
    "Europe/Moscow",
    "WF-01",
  );
  assert.deepEqual(result.errors, {});
  assert.equal(result.request.contacts, undefined);
  assert.equal(result.request.note, "");
  assert.equal(result.request.expectedRevision, 3);
  const supplied = [{ kind: "email", value: "user@example.invalid" }];
  assert.deepEqual(
    initialRequest("WF-01", "1", "", { clientId: "2", contacts: supplied })
      .contacts,
    supplied,
  );
  assert.equal(
    (initialRequest("WF-01", "1", "", {}).contacts as Draft[])[0].kind,
    "phone",
  );
});
