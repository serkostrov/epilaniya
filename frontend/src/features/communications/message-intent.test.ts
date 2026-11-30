import assert from "node:assert/strict";
import { test } from "node:test";
import {
  intentStorageKey,
  persistIntent,
  prepareIntent,
  readIntent,
  settleIntent,
  type IntentStorage,
} from "../commands/intent";
import { messageIntentScope, readMessageIntent } from "./message-intent";

const base = { userId: "user-a", networkId: "network", code: "WF-18" };
const target = {
  clientId: "client-a",
  connectionId: "connection",
  contactId: "phone-a",
  branchId: "branch-a",
  threadId: "thread-a",
};
const request = {
  ...target,
  networkId: base.networkId,
  mode: "message",
  text: "Original text",
};
const memory = () => {
  const values = new Map<string, string>();
  const storage: IntentStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  return { storage, values };
};

test("legacy unknown message is preserved without blocking another client", () => {
  const { storage } = memory();
  const original = prepareIntent(base, request, null, "original-key");
  persistIntent(storage, original);
  const other = { ...target, clientId: "client-b", threadId: "thread-b" };
  assert.equal(readMessageIntent(storage, base, other, "telegram"), null);
  const restored = readMessageIntent(storage, base, target, "telegram")!;
  assert.equal(restored.key, original.key);
  assert.deepEqual(restored.request, original.request);
  assert.equal(restored.createdAt, original.createdAt);
  assert.equal(readIntent(storage, base), null);
});

test("independent dialogs can keep their own unknown operations", () => {
  const { storage } = memory();
  const first = prepareIntent(
    messageIntentScope(base, target),
    request,
    null,
    "first-key",
  );
  const other = { ...target, threadId: "thread-b" };
  const second = prepareIntent(
    messageIntentScope(base, other),
    { ...request, ...other },
    null,
    "second-key",
  );
  persistIntent(storage, first);
  persistIntent(storage, second);
  assert.equal(
    readMessageIntent(storage, base, target, "telegram")?.key,
    first.key,
  );
  assert.equal(
    readMessageIntent(storage, base, other, "telegram")?.key,
    second.key,
  );
  assert.equal(settleIntent(storage, first, "clear", true), true);
  assert.equal(
    readMessageIntent(storage, base, other, "telegram")?.key,
    second.key,
  );
});

test("new-chat request can be recovered after the server created a thread", () => {
  const { storage } = memory();
  const originalRequest = {
    ...request,
    threadId: undefined,
    channelCode: "telegram",
  };
  const original = prepareIntent(base, originalRequest, null, "new-chat-key");
  persistIntent(storage, original);
  const restored = readMessageIntent(storage, base, target, "telegram")!;
  assert.equal(restored.key, original.key);
  assert.deepEqual(restored.request, original.request);
  const retry = prepareIntent(
    restored,
    restored.request,
    restored,
    "unused-key",
  );
  assert.equal(retry.key, original.key);
  assert.equal(retry.request.threadId, undefined);
});

test("retry keeps original branch, contact and lead when the same thread is reopened", () => {
  const { storage } = memory();
  const original = prepareIntent(
    base,
    { ...request, leadId: "original-lead" },
    null,
    "same-chat-key",
  );
  persistIntent(storage, original);
  const restored = readMessageIntent(
    storage,
    base,
    {
      ...target,
      branchId: "branch-b",
      contactId: "other-contact",
      leadId: "other-lead",
    },
    "telegram",
  )!;
  assert.deepEqual(restored.request, original.request);
  assert.equal(restored.key, original.key);
});

test("new-chat operations stay separate by channel and contact", () => {
  const { storage } = memory();
  const newTarget = { ...target, threadId: undefined, channelCode: "telegram" };
  const original = prepareIntent(
    base,
    { ...request, ...newTarget },
    null,
    "telegram-key",
  );
  persistIntent(storage, original);
  assert.equal(
    readMessageIntent(storage, base, { ...newTarget, channelCode: "whatsapp" }),
    null,
  );
  assert.equal(
    readMessageIntent(storage, base, { ...newTarget, contactId: "phone-b" }),
    null,
  );
  assert.equal(readMessageIntent(storage, base, newTarget)?.key, original.key);
});

test("migration refuses to overwrite a second operation and keeps the legacy copy", () => {
  const { storage } = memory();
  const old = prepareIntent(base, request, null, "legacy-key");
  const current = prepareIntent(
    messageIntentScope(base, target),
    { ...request, text: "Other text" },
    null,
    "current-key",
  );
  persistIntent(storage, old);
  persistIntent(storage, current);
  assert.equal(
    readMessageIntent(storage, base, target, "telegram")?.key,
    current.key,
  );
  assert.equal(readIntent(storage, base)?.key, old.key);
});

test("quota failure never erases the original unknown request", () => {
  const { storage, values } = memory();
  const old = prepareIntent(base, request, null, "quota-key");
  persistIntent(storage, old);
  storage.setItem = () => {
    throw Error("quota");
  };
  assert.throws(
    () => readMessageIntent(storage, base, target, "telegram"),
    /сохранить/,
  );
  assert.equal(JSON.parse(values.get(intentStorageKey(base))!).key, old.key);
});

test("another user, network or connection cannot pick up the saved message", () => {
  const { storage } = memory();
  persistIntent(storage, prepareIntent(base, request, null, "isolated-key"));
  assert.equal(
    readMessageIntent(
      storage,
      { ...base, userId: "user-b" },
      target,
      "telegram",
    ),
    null,
  );
  assert.equal(
    readMessageIntent(
      storage,
      { ...base, networkId: "other-network" },
      target,
      "telegram",
    ),
    null,
  );
  assert.equal(
    readMessageIntent(
      storage,
      base,
      { ...target, connectionId: "other-connection" },
      "telegram",
    ),
    null,
  );
});

test("legacy calls remain untouched and do not block messages", () => {
  const { storage } = memory();
  const call = prepareIntent(
    base,
    { ...request, mode: "call" },
    null,
    "call-key",
  );
  persistIntent(storage, call);
  assert.equal(readMessageIntent(storage, base, target, "telegram"), null);
  assert.deepEqual(readIntent(storage, base), call);
});
