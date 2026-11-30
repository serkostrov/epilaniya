import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "@/lib/api";
import type { ActionOutcome } from "@/lib/types";
import {
  intentStorageKey,
  type IntentStorage,
} from "@/features/commands/intent";
import { IntervalSession } from "./session";

const scope = {
  userId: "operator",
  networkId: "1",
  code: "WF-04:work_interval:10:new",
};
const request = {
  networkId: "1",
  branchId: "10",
  mode: "work_interval",
  employeeId: "20",
  kind: "work",
  startsAt: "2026-09-28T06:00:00Z",
  endsAt: "2026-09-28T15:00:00Z",
  note: "Смена",
};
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
const validate = (value: Record<string, unknown>) =>
  value.networkId === "1" && value.branchId === "10";
function result(body: Record<string, unknown>): ActionOutcome {
  return {
    ok: true,
    workflow: "WF-04",
    result: {
      interval: {
        recordID: "30",
        module: "work_intervals",
        revision: body.expectedRevision ? Number(body.expectedRevision) + 1 : 1,
        network_id: body.networkId,
        branch_id: body.branchId,
        employee_id: body.employeeId,
        resource_id: body.resourceId,
        kind: body.kind,
        starts_at: body.startsAt,
        ends_at: body.endsAt,
        note: body.note,
      },
    },
  };
}
const deferred = () => {
  let resolve!: (value: ActionOutcome) => void;
  const promise = new Promise<ActionOutcome>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

for (const status of [0, 500, 502, 408])
  test(`unknown HTTP ${status} retries the original key and body after remount`, async () => {
    const store = storage(),
      calls: { key: string; body: Record<string, unknown> }[] = [];
    const first = new IntervalSession(
      scope,
      store,
      validate,
      async (_, body, key) => {
        calls.push({ key, body });
        throw new ApiError(status, "FAILED", "temporary");
      },
    );
    await first.submit(request);
    assert.equal(first.intent?.state, "unknown");
    first.stop();
    const next = new IntervalSession(
      scope,
      store,
      validate,
      async (_, body, key) => {
        calls.push({ key, body });
        return result(body);
      },
    );
    assert.ok("record" in (await next.submit(next.intent!.request)));
    assert.equal(calls[0].key, calls[1].key);
    assert.deepEqual(calls[0].body, calls[1].body);
    assert.equal(store.getItem(intentStorageKey(scope)), null);
  });
test("unknown request cannot change target or content and cannot submit twice", async () => {
  const store = storage(),
    delayed = deferred();
  let calls = 0;
  const session = new IntervalSession(scope, store, validate, async () => {
    calls++;
    return delayed.promise;
  });
  const pending = session.submit(request);
  assert.deepEqual(await session.submit(request), { ignored: true });
  delayed.resolve({ ok: true, workflow: "WF-04", result: {} });
  await pending;
  assert.equal(session.intent?.state, "unknown");
  assert.ok(
    "error" in (await session.submit({ ...request, employeeId: "21" })),
  );
  assert.equal(calls, 1);
});
test("late result after stop cannot clear the stored operation or update another scope", async () => {
  const store = storage(),
    delayed = deferred();
  const old = new IntervalSession(
    scope,
    store,
    validate,
    async () => delayed.promise,
  );
  const pending = old.submit(request);
  old.stop();
  for (const changed of [
    { ...scope, userId: "other" },
    { ...scope, networkId: "2" },
    { ...scope, code: "WF-04:work_interval:11:new" },
    { ...scope, code: "WF-04:work_interval:10:99" },
  ])
    assert.equal(new IntervalSession(changed, store, () => true).intent, null);
  delayed.resolve(result(request));
  assert.deepEqual(await pending, { ignored: true });
  assert.ok(store.getItem(intentStorageKey(scope)));
});
test("revision rejection permits a new versioned operation with a new key", async () => {
  const store = storage(),
    keys: string[] = [];
  const session = new IntervalSession(
    scope,
    store,
    validate,
    async (_, body, key) => {
      keys.push(key);
      if (keys.length === 1)
        throw new ApiError(409, "REVISION_CONFLICT", "Обновите данные");
      return result(body);
    },
  );
  const first = await session.submit({
    ...request,
    intervalId: "30",
    expectedRevision: 2,
  });
  assert.ok("error" in first && first.conflict);
  assert.equal(session.intent?.state, "rejected");
  assert.ok(
    "record" in
      (await session.submit({
        ...request,
        intervalId: "30",
        expectedRevision: 3,
      })),
  );
  assert.notEqual(keys[0], keys[1]);
});
test("a failed durable write prevents sending the command", async () => {
  let calls = 0;
  const session = new IntervalSession(
    scope,
    {
      ...storage(),
      setItem: () => {
        throw new Error("full");
      },
    },
    validate,
    async () => {
      calls++;
      return result(request);
    },
  );
  assert.ok("error" in (await session.submit(request)));
  assert.equal(calls, 0);
});
test("authentication denial during a retry does not resolve an earlier unknown outcome", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const session = new IntervalSession(
      scope,
      storage(),
      validate,
      async () => {
        if (calls++ === 0) throw new ApiError(0, "NETWORK_ERROR", "offline");
        throw new ApiError(status, "FORBIDDEN", "Нет доступа");
      },
    );
    await session.submit(request);
    const key = session.intent?.key;
    await session.submit(request);
    assert.equal(session.intent?.state, "unknown");
    assert.equal(session.intent?.key, key);
    await session.submit({ ...request, employeeId: "21" });
    assert.equal(calls, 2);
  }
});
test("foreign and malformed stored operations fail closed", () => {
  const store = storage();
  store.setItem(intentStorageKey(scope), "{broken");
  assert.throws(
    () => new IntervalSession(scope, store, validate),
    /Не удалось прочитать/,
  );
});
