import assert from "node:assert/strict";
import test from "node:test";
import {
  intentStorageKey,
  persistIntent,
  prepareIntent,
} from "../commands/intent";
import { readTaskIntent, taskIntentCode, validTaskIntent } from "./task-intent";

const base = {
  networkId: "10",
  mode: "task_save",
  title: "Позвонить клиенту",
  dueAt: null,
  assignedTo: null,
};

test("edit intent requires the same task and exact update shape", () => {
  const context = { networkId: "10", taskId: "55" };
  assert.equal(
    validTaskIntent(
      {
        ...base,
        taskId: "55",
        expectedRevision: 4,
        done: true,
      },
      context,
    ),
    true,
  );
  assert.equal(
    validTaskIntent(
      {
        ...base,
        taskId: "56",
        expectedRevision: 4,
        done: true,
      },
      context,
    ),
    false,
  );
  assert.equal(
    validTaskIntent(
      {
        ...base,
        taskId: "55",
        expectedRevision: 4,
        done: true,
        leadId: "33",
      },
      context,
    ),
    false,
  );
});

test("create intent keeps a fixed lead relation and rejects malformed bodies", () => {
  const context = { networkId: "10", leadId: "33" };
  assert.equal(validTaskIntent({ ...base, leadId: "33" }, context), true);
  assert.equal(validTaskIntent({ ...base, leadId: "34" }, context), false);
  assert.equal(
    validTaskIntent({ ...base, leadId: "33", unknown: true }, context),
    false,
  );
});

test("generic create intent still requires a relation", () => {
  assert.equal(
    validTaskIntent({ ...base, clientId: "31" }, { networkId: "10" }),
    true,
  );
  assert.equal(validTaskIntent({ ...base }, { networkId: "10" }), false);
});

test("rejects a lead create intent that smuggles another relation", () => {
  assert.equal(
    validTaskIntent(
      { ...base, leadId: "33", clientId: "31" },
      { networkId: "10", leadId: "33" },
    ),
    false,
  );
});

test("reopens a branch assignment with the original revision, payload and operation key", () => {
  const context = { networkId: "10", taskId: "55" };
  const scope = {
    userId: "77",
    networkId: "10",
    code: taskIntentCode("55", true, ""),
  };
  const previousScope = { ...scope, code: "WF-13:task:55:branch:20" };
  const request = {
    ...base,
    taskId: "55",
    expectedRevision: 4,
    done: false,
    branchId: "20",
  };
  const operation = prepareIntent(
    scope,
    request,
    null,
    "original-operation-key",
  );
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
  };
  persistIntent(storage, operation);
  const reopenedScope = { ...scope, code: taskIntentCode("55", true, "20") };
  const reopened = readTaskIntent(
    storage,
    reopenedScope,
    context,
    previousScope,
  );
  assert.notEqual(
    taskIntentCode("new:31", false, ""),
    taskIntentCode("new:31", false, "20"),
  );
  assert.equal(
    readTaskIntent(storage, { ...reopenedScope, userId: "78" }, context),
    null,
  );
  assert.equal(
    readTaskIntent(
      storage,
      { ...reopenedScope, code: taskIntentCode("56", true, "20") },
      { ...context, taskId: "56" },
    ),
    null,
  );
  assert.deepEqual(reopened, operation);
  assert.deepEqual(
    prepareIntent(scope, request, reopened, "unused-new-key"),
    operation,
  );
  assert.equal(
    validTaskIntent(request, { ...context, taskHasLead: true }),
    false,
  );
  assert.equal(
    validTaskIntent({ ...request, branchId: "invalid" }, context),
    false,
  );
  assert.equal(validTaskIntent(request, { ...context, taskId: "56" }), false);

  const oldRequest = {
    ...base,
    taskId: "55",
    expectedRevision: 3,
    done: false,
  };
  const legacy = prepareIntent(
    previousScope,
    oldRequest,
    null,
    "legacy-operation-key",
  );
  storage.removeItem(intentStorageKey(scope));
  persistIntent(storage, legacy);
  assert.deepEqual(
    readTaskIntent(storage, scope, context, previousScope),
    legacy,
  );
});
