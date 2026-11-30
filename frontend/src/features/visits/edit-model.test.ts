import test from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import type { JsonSchema, Schema } from "@/lib/types";
import {
  buildVisitEditRequest,
  confirmedVisitEdit,
  matchesVisitEdit,
  editRequestDraft,
  validVisitEditRequest,
  visitEditDraft,
  visitEditWorkflow,
} from "./edit-model";

const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
const record = {
  recordID: "10",
  module: "visits",
  revision: 3,
  network_id: "1",
  branch_id: "2",
  client_id: null,
  employee_id: null,
  starts_at: "2026-09-28T06:00:00Z",
  ends_at: null,
  state_id: "4",
  source_legacy_visit_id: "9",
  note: null,
};
const context = { userId: "7", networkId: "1", branchId: "2", record };
test("category-only edit keeps unknown visit facts and compares IDs as a set", () => {
  const incomplete = {
    ...context,
    record: {
      ...record,
      source_legacy_visit_id: null,
      category_ids: ["21", "20"],
    },
  };
  const baseline = visitEditDraft(incomplete.record, "Europe/Moscow");
  const build = (patch: Partial<typeof baseline>) =>
    buildVisitEditRequest(
      { ...baseline, reason: "Категории", ...patch },
      incomplete,
      "Europe/Moscow",
      schema,
    );
  const changed = build({ categoryIds: ["22", "21"] });
  assert.deepEqual(changed.errors, {});
  assert.deepEqual(changed.request.patch, { categoryIds: ["21", "22"] });
  assert.deepEqual(build({ categoryIds: [] }).request.patch, {
    categoryIds: [],
  });
  assert.deepEqual(build({ categoryIds: ["20", "21"] }).request.patch, {});
  assert.ok(Object.keys(build({ categoryIds: ["20", "21"] }).errors).length);
  const mixed = build({ categoryIds: ["22"], note: "Изменение" });
  assert.ok(
    mixed.errors.clientId && mixed.errors.employeeId && mixed.errors.endsAt,
  );
  for (const categoryIds of [
    ["20", "20"],
    ["0"],
    Array.from({ length: 51 }, (_, i) => String(i + 1)),
  ])
    assert.ok(build({ categoryIds }).errors.categoryIds);
});
test("category receipts and restored drafts preserve set semantics and exact selected values", () => {
  const request = {
    networkId: "1",
    mode: "edit",
    visitId: "10",
    expectedRevision: 3,
    reason: "Категории",
    patch: { categoryIds: ["22", "21"] },
  };
  const fresh = { ...record, revision: 4, category_ids: ["21", "22"] };
  assert.equal(validVisitEditRequest(request, context, schema), true);
  assert.deepEqual(
    editRequestDraft(request, record, "Europe/Moscow").categoryIds,
    ["21", "22"],
  );
  assert.ok(
    confirmedVisitEdit(
      { ok: true, workflow: "WF-05", result: { visit: fresh } },
      request,
      "2",
    ),
  );
  assert.equal(
    matchesVisitEdit({ ...fresh, category_ids: ["21"] }, request, "2"),
    false,
  );
  assert.equal(
    matchesVisitEdit(
      { ...fresh, category_ids: ["21", "22", "22"] },
      request,
      "2",
    ),
    false,
  );
  assert.equal(
    matchesVisitEdit(
      { ...fresh, category_ids: undefined },
      { ...request, patch: { categoryIds: [] } },
      "2",
    ),
    true,
  );
  for (const categoryIds of [
    null,
    "21",
    [21],
    ["21", "21"],
    Array.from({ length: 51 }, (_, i) => String(i + 1)),
  ])
    assert.equal(
      validVisitEditRequest(
        { ...request, patch: { categoryIds } },
        context,
        schema,
      ),
      false,
    );
});
test("runtime without category edit contract still edits existing fields and refuses category patches", () => {
  const older = structuredClone(schema);
  delete older.properties!.patch.properties!.categoryIds;
  const draft = {
    ...visitEditDraft(record, "Europe/Moscow"),
    reason: "Комментарий",
    note: "Новое",
  };
  assert.deepEqual(
    buildVisitEditRequest(draft, context, "Europe/Moscow", older).errors,
    {},
  );
  assert.ok(
    buildVisitEditRequest(
      { ...draft, categoryIds: ["20"] },
      context,
      "Europe/Moscow",
      older,
    ).errors.form,
  );
});
test("visit edit is gated by the actual workflow mode and permission", () => {
  const base = {
    modules: [],
    actor: {},
    permissions: { actions: ["WF-05"], editableModules: [] },
    workflows: [{ code: "WF-05", title: "", inputSchema: schema }],
  } as unknown as Schema;
  assert.ok(visitEditWorkflow(base));
  assert.equal(
    visitEditWorkflow({
      ...base,
      permissions: { actions: [], editableModules: [] },
    }),
    undefined,
  );
  assert.equal(
    visitEditWorkflow({
      ...base,
      workflows: [
        {
          ...base.workflows[0],
          inputSchema: { properties: { mode: { enum: ["move", "cancel"] } } },
        },
      ],
    }),
    undefined,
  );
});
test("nullable edit creates only changed fields, without invented duration, branch or client", () => {
  const draft = visitEditDraft(record, "Europe/Moscow");
  assert.equal(draft.startsAt, "2026-09-28T09:00:00");
  assert.equal(draft.endsAt, "");
  assert.equal(draft.employeeId, "");
  const built = buildVisitEditRequest(
    { ...draft, note: "Уточнение", reason: "Комментарий" },
    context,
    "Europe/Moscow",
    schema,
  );
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request, {
    networkId: "1",
    mode: "edit",
    visitId: "10",
    expectedRevision: 3,
    reason: "Комментарий",
    patch: { note: "Уточнение" },
  });
  assert.equal(validVisitEditRequest(built.request, context, schema), true);
});
test("clearing known references and ending preserves explicit nulls in the wire request", () => {
  const known = {
    ...context,
    record: {
      ...record,
      client_id: "11",
      employee_id: "12",
      ends_at: "2026-09-28T07:00:00Z",
    },
  };
  const built = buildVisitEditRequest(
    {
      ...visitEditDraft(known.record, "Europe/Moscow"),
      clientId: "",
      employeeId: "",
      endsAt: "",
      reason: "Уточнение",
    },
    known,
    "Europe/Moscow",
    schema,
  );
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request.patch, {
    clientId: null,
    employeeId: null,
    endsAt: null,
  });
  const restored = editRequestDraft(
    built.request,
    known.record,
    "Europe/Moscow",
  );
  assert.equal(restored.endsAt, "");
  assert.equal(restored.clientId, "");
});
test("invalid local time, reverse interval and non-import state edits fail before send; blank reason is automatic", () => {
  const draft = {
    ...visitEditDraft(record, "Europe/Moscow"),
    reason: "Уточнение",
  };
  assert.ok(
    buildVisitEditRequest(
      { ...draft, endsAt: "2026-09-28T08:59:00" },
      context,
      "Europe/Moscow",
      schema,
    ).errors.endsAt,
  );
  assert.ok(
    buildVisitEditRequest(
      { ...draft, startsAt: "2026-03-29T02:30:00" },
      context,
      "Europe/Berlin",
      schema,
    ).errors.startsAt,
  );
  const withoutReason = buildVisitEditRequest(
    { ...draft, note: "Новое", reason: "" },
    context,
    "Europe/Moscow",
    schema,
  );
  assert.equal(withoutReason.errors.reason, undefined);
  assert.equal(withoutReason.request.reason, "Редактирование записи");
  const ordinary = {
    ...context,
    record: {
      ...record,
      client_id: "11",
      employee_id: "12",
      ends_at: "2026-09-28T07:00:00Z",
      source_legacy_visit_id: null,
    },
  };
  assert.ok(
    buildVisitEditRequest(
      {
        ...visitEditDraft(ordinary.record, "Europe/Moscow"),
        reason: "Уточнение",
        stateId: "5",
      },
      ordinary,
      "Europe/Moscow",
      schema,
    ).errors.form,
  );
  const cleared = buildVisitEditRequest(
    {
      ...visitEditDraft(ordinary.record, "Europe/Moscow"),
      clientId: "",
      employeeId: "",
      endsAt: "",
      reason: "Уточнение",
    },
    ordinary,
    "Europe/Moscow",
    schema,
  );
  assert.ok(
    cleared.errors.clientId &&
      cleared.errors.employeeId &&
      cleared.errors.endsAt,
  );
  assert.ok(
    buildVisitEditRequest(
      { ...draft, endsAt: "2026-09-29T09:01:00" },
      context,
      "Europe/Moscow",
      schema,
    ).errors.endsAt,
  );
  assert.deepEqual(
    buildVisitEditRequest(
      { ...draft, stateId: "5" },
      context,
      "Europe/Moscow",
      schema,
    ).errors,
    {},
  );
});
test("saved request cannot change context or add unsupported item/duration fields", () => {
  const request = {
    networkId: "1",
    mode: "edit",
    visitId: "10",
    expectedRevision: 3,
    reason: "Уточнение",
    patch: { note: "Новое" },
  };
  for (const candidate of [
    { ...request, networkId: "99" },
    { ...request, visitId: "11" },
    { ...request, branchId: "3" },
    { ...request, patch: { durationMinutes: 30 } },
    { ...request, patch: { items: [] } },
    { ...request, expectedRevision: 0 },
  ])
    assert.equal(validVisitEditRequest(candidate, context, schema), false);
  assert.equal(
    validVisitEditRequest(request, { ...context, branchId: "99" }, schema),
    false,
  );
});
test("confirmation requires identity, revision, nulls and every edited value", () => {
  const request = {
    networkId: "1",
    mode: "edit",
    visitId: "10",
    expectedRevision: 3,
    reason: "Уточнение",
    patch: { endsAt: null, note: "Новое" },
  };
  const fresh = { ...record, revision: 4, note: "Новое" };
  assert.deepEqual(
    confirmedVisitEdit(
      { ok: true, workflow: "WF-05", result: { visit: fresh } },
      request,
      "2",
    ),
    fresh,
  );
  for (const change of [
    { revision: 3 },
    { revision: 5 },
    { recordID: "11" },
    { branch_id: "3" },
    { note: "Другое" },
    { ends_at: "2026-09-28T07:00:00Z" },
  ])
    assert.equal(
      confirmedVisitEdit(
        {
          ok: true,
          workflow: "WF-05",
          result: { visit: { ...fresh, ...change } },
        },
        request,
        "2",
      ),
      undefined,
    );
});

test("note-only correction does not require missing appointment facts or integral legacy duration", () => {
  for (const extra of [
    { source_legacy_visit_id: null },
    { ends_at: "2026-09-28T06:30:30Z" },
  ]) {
    const c = { ...context, record: { ...record, ...extra } },
      draft = visitEditDraft(c.record, "Europe/Moscow");
    const result = buildVisitEditRequest(
      { ...draft, note: "TEST note", reason: "Комментарий администратора" },
      c,
      "Europe/Moscow",
      schema,
    );
    assert.deepEqual(result.errors, {});
    assert.deepEqual(result.request.patch, { note: "TEST note" });
  }
});
