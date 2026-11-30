import test from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import { commandSchemaFor } from "../../modules/domain/operations/command-schema.mjs";
import type { JsonSchema } from "@/lib/types";
import {
  buildVisitStatusCorrection,
  restorableCommandIntent,
  restoreCommandIntent,
} from "@/features/commands/booking-intent";
import { initialRequest } from "@/features/commands/catalog";
import { buildRequest, requestToDraft } from "@/features/commands/schema-model";
import {
  canonical,
  persistIntent,
  prepareIntent,
  readIntent,
  type Intent,
} from "@/features/commands/intent";

for (const code of ["WF-04", "WF-07"] as const) {
  const context = {
    userId: "7",
    networkId: "1",
    code,
    branchId: "3",
    allowedBranchIds: ["3"],
    actions: [code],
    initial: { clientId: "2" },
  };
  const schema = commandSchemaFor(
    { superuser: false, access: { operations: [] } },
    code,
    WORKFLOW_INPUT_SCHEMAS[code],
  ) as JsonSchema;
  const request = {
    networkId: "1",
    clientId: "2",
    branchId: "3",
    employeeId: "4",
    items: [{ serviceId: "5" }],
    ...(code === "WF-04"
      ? { startsAt: "2026-10-01T10:00:00Z" }
      : { startsAtList: ["2026-10-01T10:00:00Z"] }),
  };
  const original = prepareIntent(
    context,
    request,
    null,
    "previous-runtime-operation",
  );
  const currentIntent = {
    ...original,
    request: { ...request, sourceId: "6" },
  };
  test(`${code} a rejected previous slot cannot replace the calendar caller's new branch, employee or time`, () => {
    const rejected: Intent = { ...currentIntent, state: "rejected" };
    const before = canonical(rejected);
    for (const initial of [
      {
        branchId: "9",
        employeeId: "8",
        ...(code === "WF-04"
          ? { startsAt: "2026-10-02T11:15:00Z" }
          : { startsAtList: ["2026-10-02T11:15:00Z"] }),
      },
      { branchId: "3", employeeId: "8" },
      {
        branchId: "3",
        ...(code === "WF-04"
          ? { startsAt: "2026-10-02T11:15:00Z" }
          : { startsAtList: ["2026-10-02T11:15:00Z"] }),
      },
    ]) {
      const nextContext = {
        ...context,
        branchId: initial.branchId,
        allowedBranchIds: ["3", "9"],
        initial,
      };
      // The same restoration -> initialRequest -> requestToDraft pipeline as CommandSession.
      const restored = restoreCommandIntent(schema, rejected, nextContext);
      const seeded =
        restored?.request ??
        initialRequest(
          code,
          nextContext.networkId,
          nextContext.branchId,
          initial,
        );
      assert.equal(restored, null);
      const draft = requestToDraft(schema, seeded, "Europe/Moscow", code);
      assert.equal(draft.branchId, initial.branchId);
      assert.equal(draft.employeeId, initial.employeeId);
      if ("startsAt" in initial)
        assert.equal(draft.startsAt, "2026-10-02T14:15:00");
      if ("startsAtList" in initial)
        assert.deepEqual(draft.startsAtList, ["2026-10-02T14:15:00"]);
      assert.equal(draft.clientId, undefined);
      assert.equal(draft.sourceId, undefined);
      const next = prepareIntent(
        nextContext,
        { ...currentIntent.request, ...initial },
        restored,
        "fresh-calendar-slot-key",
      );
      assert.equal(next.key, "fresh-calendar-slot-key");
    }
    assert.equal(canonical(rejected), before);
    assert.equal(restoreCommandIntent(schema, rejected, context), null);
  });
  test(`${code} current-schema unknown retries only the exact saved context and remains immutable when blocked`, () => {
    const before = canonical(currentIntent);
    const restored = restoreCommandIntent(schema, currentIntent, context);
    assert.equal(restored, currentIntent);
    assert.equal(
      prepareIntent(context, restored!.request, restored, "unused-key"),
      currentIntent,
    );
    for (const change of [
      { userId: "8" },
      { networkId: "9" },
      { branchId: "9" },
      { allowedBranchIds: [] },
      { actions: [] },
      { initial: { employeeId: "8" } },
      { initial: { clientId: "9" } },
      { initial: { branchId: "9" } },
      {
        initial:
          code === "WF-04"
            ? { startsAt: "2026-10-02T10:00:00Z" }
            : { startsAtList: ["2026-10-02T10:00:00Z"] },
      },
    ]) {
      assert.equal(
        restorableCommandIntent(schema, currentIntent, {
          ...context,
          ...change,
        }),
        false,
      );
      assert.throws(
        () =>
          restoreCommandIntent(schema, currentIntent, {
            ...context,
            ...change,
          }),
        /сохранённую операцию/,
      );
      assert.equal(canonical(currentIntent), before);
    }
  });
  test(`${code} terminal intents from another actor or network are never silently discarded`, () => {
    const rejected: Intent = { ...currentIntent, state: "rejected" };
    for (const change of [{ userId: "8" }, { networkId: "9" }])
      assert.throws(
        () =>
          restoreCommandIntent(schema, rejected, {
            ...context,
            ...change,
            initial: { branchId: "9", employeeId: "8" },
          }),
        /сохранённую операцию/,
      );
    assert.throws(
      () =>
        restoreCommandIntent(schema, currentIntent, {
          ...context,
          actions: [],
        }),
      /сохранённую операцию/,
    );
    assert.equal(restoreCommandIntent(schema, null, context), null);
  });
  test(`${code} restores only a persisted unknown legacy request with exactly the same body and key`, () => {
    const map = new Map<string, string>(),
      storage = {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
          map.set(key, value);
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      };
    persistIntent(storage, original);
    const saved = readIntent(storage, context)!;
    const before = JSON.stringify(saved);
    assert.equal(restorableCommandIntent(schema, saved, context), true);
    const retry = prepareIntent(
      context,
      saved.request,
      saved,
      "must-not-be-used",
    );
    assert.equal(retry, saved);
    assert.equal(retry.key, original.key);
    assert.equal(canonical(retry.request), canonical(original.request));
    assert.equal(JSON.stringify(saved), before);
    const draft = requestToDraft(schema, request, "UTC", code);
    assert.ok(buildRequest(schema, draft, "UTC", code).errors.sourceId);
    assert.equal(
      restorableCommandIntent(schema, { ...saved, state: "rejected" }, context),
      false,
    );
    assert.equal(
      restorableCommandIntent(
        schema,
        { ...saved, state: "draft" } as unknown as Intent,
        context,
      ),
      false,
    );
    assert.equal(
      restorableCommandIntent(schema, saved, {
        ...context,
        branchId: "9",
        initial: { clientId: "2", branchId: "3" },
      }),
      false,
    );
    for (const change of [
      { userId: "8" },
      { networkId: "9" },
      { branchId: "9" },
      { initial: { clientId: "9" } },
      { allowedBranchIds: [] },
      { actions: [] },
    ])
      assert.equal(
        restorableCommandIntent(schema, saved, { ...context, ...change }),
        false,
      );
    assert.equal(
      restorableCommandIntent(schema, saved, {
        ...context,
        initial: { clientId: "2", leadId: "8" },
      }),
      false,
    );
  });
  test(`${code} compatibility cannot normalize invalid source or bypass any other current rule`, () => {
    for (const change of [
      { sourceId: null },
      { sourceId: "" },
      { sourceId: "invalid" },
      { employeeId: "invalid" },
      { clientId: null },
      { extra: true },
      { networkId: "9" },
    ])
      assert.equal(
        restorableCommandIntent(
          schema,
          { ...original, request: { ...request, ...change } },
          context,
        ),
        false,
      );
    const invalid = { ...original, request: { ...request } };
    delete (invalid.request as Record<string, unknown>).employeeId;
    assert.equal(restorableCommandIntent(schema, invalid, context), false);
    const scopeMismatch = { ...original, userId: "8" } as Intent;
    assert.equal(
      restorableCommandIntent(schema, scopeMismatch, context),
      false,
    );
    const stricter = structuredClone(schema);
    stricter.required = [...(stricter.required ?? []), "sourceId"];
    assert.equal(restorableCommandIntent(stricter, original, context), false);
  });
}

for (const [code, request, initial, other] of [
  [
    "WF-10",
    { networkId: "1", productId: "11", mode: "expire", reason: "Закрыть" },
    { productId: "11" },
    { productId: "12" },
  ],
  [
    "WF-29",
    {
      networkId: "1",
      mode: "staff",
      employeeId: "11",
      expectedRevision: 2,
      employee: { full_name: "Иван Иванов", status: "active" },
    },
    { mode: "staff", employeeId: "11", employee: {} },
    { mode: "staff", employeeId: "12", employee: {} },
  ],
] as const) {
  test(`${code} saved unknown operation stays bound to its product or employee and action`, () => {
    const scope = { userId: "7", networkId: "1", code };
    const schema = WORKFLOW_INPUT_SCHEMAS[code] as JsonSchema;
    const intent = prepareIntent(
      scope,
      { ...request },
      null,
      "fixed-entity-operation",
    );
    const context = {
      ...scope,
      branchId: "",
      allowedBranchIds: ["3"],
      actions: [code],
      initial,
    };
    const before = canonical(intent);
    assert.equal(restorableCommandIntent(schema, intent, context), true);
    assert.equal(restoreCommandIntent(schema, intent, context), intent);
    assert.equal(
      restorableCommandIntent(schema, intent, { ...context, initial: other }),
      false,
    );
    assert.throws(
      () =>
        restoreCommandIntent(schema, intent, { ...context, initial: other }),
      /сохранённую операцию/,
    );
    assert.equal(
      restoreCommandIntent(
        schema,
        { ...intent, state: "rejected" },
        { ...context, initial: other },
      ),
      null,
    );
    if (code === "WF-29") {
      const otherAction = {
        ...context,
        initial: { mode: "staff", employeeId: "11", branches: [] },
      };
      assert.equal(restorableCommandIntent(schema, intent, otherAction), false);
      assert.throws(
        () => restoreCommandIntent(schema, intent, otherAction),
        /сохранённую операцию/,
      );
    }
    assert.equal(canonical(intent), before);
  });
}

const moveSchema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
const moveContext = {
  userId: "7",
  networkId: "1",
  code: "WF-05",
  branchId: "3",
  allowedBranchIds: ["3"],
  actions: ["WF-05"],
  initial: { visitId: "10", mode: "move" },
};
const move = prepareIntent(
  moveContext,
  {
    networkId: "1",
    visitId: "10",
    mode: "move",
    branchId: "3",
    startsAt: "2026-10-01T10:00:00Z",
    expectedRevision: 2,
  },
  null,
  "same-move-operation",
);
test("WF-05 unknown retry stays on the original visit and mode", () => {
  assert.equal(restoreCommandIntent(moveSchema, move, moveContext), move);
  assert.throws(() =>
    restoreCommandIntent(moveSchema, move, {
      ...moveContext,
      initial: { visitId: "11", mode: "move" },
    }),
  );
  assert.throws(() =>
    restoreCommandIntent(moveSchema, move, {
      ...moveContext,
      initial: { visitId: "10", mode: "cancel" },
    }),
  );
});
test("WF-05 confirmed rejection does not lock a new visit or action", () => {
  assert.equal(
    restoreCommandIntent(
      moveSchema,
      { ...move, state: "rejected" },
      { ...moveContext, initial: { visitId: "11", mode: "move" } },
    ),
    null,
  );
  assert.equal(
    restoreCommandIntent(
      moveSchema,
      { ...move, state: "rejected" },
      { ...moveContext, initial: { visitId: "10", mode: "cancel" } },
    ),
    null,
  );
});

test("compact imported status correction cannot restore an unknown comment or different status patch", () => {
  const context = {
    userId: "7",
    networkId: "1",
    code: "WF-05",
    branchId: "3",
    allowedBranchIds: ["3"],
    actions: ["WF-05"],
    initial: { visitId: "2", mode: "edit", patch: { stateId: "5" } },
  };
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
  const request = {
    networkId: "1",
    visitId: "2",
    mode: "edit",
    expectedRevision: 1,
    reason: "Исправить статус",
    patch: { stateId: "5" },
  };
  const exact = {
    ...prepareIntent(context, request, null, "status-operation"),
    state: "unknown" as const,
  };
  assert.equal(restoreCommandIntent(schema, exact, context), exact);
  for (const patch of [
    { note: "Комментарий" },
    { stateId: "6" },
    { stateId: "5", note: "Комментарий" },
  ]) {
    const foreign = { ...exact, request: { ...request, patch } };
    assert.throws(
      () => restoreCommandIntent(schema, foreign, context),
      /сохранённую операцию/,
    );
    assert.equal(
      restoreCommandIntent(schema, { ...foreign, state: "rejected" }, context),
      null,
    );
  }
});

test("compact status survives generic hidden patch and strips unrelated record context", () => {
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
  const initial = {
    visitId: "2",
    mode: "edit",
    expectedRevision: 4,
    reason: "  Подтверждение клиента  ",
    patch: { stateId: "5" },
    clientId: "8",
    employeeId: "9",
    branchId: "3",
  };
  const draft = requestToDraft(
    schema,
    initialRequest("WF-05", "1", "3", initial),
    "Europe/Moscow",
    "WF-05",
  );
  const built = buildVisitStatusCorrection(schema, draft, initial, "1");
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request, {
    networkId: "1",
    mode: "edit",
    visitId: "2",
    expectedRevision: 4,
    reason: "Подтверждение клиента",
    patch: { stateId: "5" },
  });
});
test("compact status validates mandatory reason revision and canonical patch schema", () => {
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
  const initial = { visitId: "2", patch: { stateId: "5" } };
  for (const draft of [
    { expectedRevision: 4, reason: " " },
    { expectedRevision: 0, reason: "Причина" },
    { expectedRevision: "broken", reason: "Причина" },
  ])
    assert.ok(
      Object.keys(
        buildVisitStatusCorrection(schema, draft, initial, "1").errors,
      ).length,
    );
  assert.ok(
    Object.keys(
      buildVisitStatusCorrection(
        schema,
        { expectedRevision: 4, reason: "Причина" },
        { ...initial, patch: { stateId: "bad" } },
        "1",
      ).errors,
    ).length,
  );
});
