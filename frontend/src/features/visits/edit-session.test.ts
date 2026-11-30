import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { ApiError } from "@/lib/api";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import {
  intentStorageKey,
  type IntentStorage,
} from "@/features/commands/intent";
import { visitEditScope } from "./edit-model";
import { VisitEditSession } from "./edit-session";

const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
const context = {
  userId: "7",
  networkId: "1",
  branchId: "2",
  record: {
    recordID: "10",
    module: "visits",
    revision: 3,
    network_id: "1",
    branch_id: "2",
    starts_at: "2026-09-28T06:00:00Z",
    ends_at: null,
    note: null,
  },
};
const request = {
  networkId: "1",
  mode: "edit",
  visitId: "10",
  expectedRevision: 3,
  reason: "Уточнение",
  patch: { note: "Новое", endsAt: null },
};
test("unknown category edit retries its frozen set envelope and confirms reordered readback", async () => {
  const store = storage(),
    calls: { body: Record<string, unknown>; key: string }[] = [];
  const categories = { ...request, patch: { categoryIds: ["22", "21"] } };
  const first = new VisitEditSession(
    context,
    schema,
    store,
    async (_, body, key) => {
      calls.push({ body: structuredClone(body), key });
      throw new ApiError(0, "NETWORK", "Offline");
    },
  );
  await first.submit(categories);
  assert.equal(first.intent?.state, "unknown");
  first.stop();
  const actual = { ...saved(), category_ids: ["21", "22"] };
  const next = new VisitEditSession(
    context,
    schema,
    store,
    async (_, body, key) => {
      calls.push({ body: structuredClone(body), key });
      return { ok: true, workflow: "WF-05", result: { visit: actual } };
    },
    async () => ({ ...actual, category_ids: ["22", "21"] }),
  );
  assert.ok("record" in (await next.submit(next.intent!.request)));
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(calls[1].body.patch, { categoryIds: ["22", "21"] });
  assert.equal(store.getItem(intentStorageKey(visitEditScope(context))), null);
  const wrong = new VisitEditSession(
    context,
    schema,
    storage(),
    async () => ({ ok: true, workflow: "WF-05", result: { visit: actual } }),
    async () => ({ ...actual, category_ids: ["21"] }),
  );
  assert.ok("error" in (await wrong.submit(categories)));
  assert.equal(wrong.intent?.state, "unknown");
});
test("malformed persisted edit cannot be retried", () => {
  const store = storage();
  store.setItem(intentStorageKey(visitEditScope(context)), "{broken");
  assert.throws(
    () => new VisitEditSession(context, schema, store),
    /Не удалось прочитать/,
  );
});
function saved(body = request): RecordData {
  return {
    ...context.record,
    revision: Number(body.expectedRevision) + 1,
    note: "Новое",
  };
}
function result(body = request): ActionOutcome {
  return { ok: true, workflow: "WF-05", result: { visit: saved(body) } };
}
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
for (const status of [0, 500, 408])
  test(`unknown ${status} retries identical body and key, then requires independent readback`, async () => {
    const store = storage(),
      calls: { body: Record<string, unknown>; key: string }[] = [];
    const first = new VisitEditSession(
      context,
      schema,
      store,
      async (_, body, key) => {
        calls.push({ body, key });
        throw new ApiError(status, "TEMPORARY", "Недоступно");
      },
    );
    await first.submit(request);
    first.stop();
    const next = new VisitEditSession(
      context,
      schema,
      store,
      async (_, body, key) => {
        calls.push({ body, key });
        return result();
      },
      async (path) => {
        assert.equal(path, "/v1/records/visits/10?networkId=1");
        return saved();
      },
    );
    assert.ok("record" in (await next.submit(next.intent!.request)));
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(
      store.getItem(intentStorageKey(visitEditScope(context))),
      null,
    );
  });
test("readback failure retains the exact operation; a mismatched readback never reports success", async () => {
  const store = storage();
  for (const read of [
    async () => {
      throw new ApiError(403, "FORBIDDEN", "Нет доступа");
    },
    async () => ({ ...saved(), note: "Другое" }),
  ]) {
    const session = new VisitEditSession(
      context,
      schema,
      store,
      async () => result(),
      read,
    );
    assert.ok("error" in (await session.submit(request)));
    assert.equal(session.intent?.state, "unknown");
  }
});
test("late execution or readback after context disposal cannot clear the saved operation", async () => {
  for (const phase of ["execute", "read"]) {
    const store = storage();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VisitEditSession(
      context,
      schema,
      store,
      async () => {
        if (phase === "execute") await wait;
        return result();
      },
      async () => {
        await wait;
        return saved();
      },
    );
    const pending = session.submit(request);
    await Promise.resolve();
    session.stop();
    release();
    assert.deepEqual(await pending, { ignored: true });
    assert.ok(store.getItem(intentStorageKey(visitEditScope(context))));
    for (const changed of [
      { ...context, userId: "8" },
      { ...context, networkId: "3" },
      { ...context, branchId: "4" },
      { ...context, record: { ...context.record, recordID: "11" } },
    ])
      assert.equal(new VisitEditSession(changed, schema, store).intent, null);
  }
});
test("unknown edit cannot be changed or double-submitted and authentication denial keeps it unknown", async () => {
  const store = storage();
  let calls = 0,
    release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = new VisitEditSession(context, schema, store, async () => {
    calls++;
    if (calls === 1) {
      await wait;
      throw new ApiError(0, "NETWORK", "Offline");
    }
    throw new ApiError(401, "DENIED", "Нет доступа");
  });
  const pending = session.submit(request);
  assert.deepEqual(await session.submit(request), { ignored: true });
  release();
  await pending;
  const key = session.intent?.key;
  await session.submit({ ...request, patch: { note: "Другое" } });
  assert.equal(calls, 1);
  await session.submit(request);
  assert.equal(session.intent?.state, "unknown");
  assert.equal(session.intent?.key, key);
});
test("revision conflict allows a new key only for the refreshed version; storage failure sends nothing", async () => {
  const keys: string[] = [],
    store = storage();
  const first = new VisitEditSession(
    context,
    schema,
    store,
    async (_, __, key) => {
      keys.push(key);
      throw new ApiError(409, "REVISION_CONFLICT", "Обновите");
    },
  );
  const failure = await first.submit(request);
  assert.ok("error" in failure && failure.conflict);
  const second = new VisitEditSession(
    { ...context, record: { ...context.record, revision: 4 } },
    schema,
    store,
    async (_, body, key) => {
      keys.push(key);
      return result(body as typeof request);
    },
    async () => saved({ ...request, expectedRevision: 4 }),
  );
  assert.ok(
    "record" in (await second.submit({ ...request, expectedRevision: 4 })),
  );
  assert.notEqual(keys[0], keys[1]);
  let called = false;
  const blocked = new VisitEditSession(
    context,
    schema,
    {
      ...storage(),
      setItem: () => {
        throw new Error("full");
      },
    },
    async () => {
      called = true;
      return result();
    },
  );
  assert.ok("error" in (await blocked.submit(request)));
  assert.equal(called, false);
});
