import test from "node:test";
import assert from "node:assert/strict";
import { currentCommandOutcome } from "@/features/commands/command-outcome";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
for (const boundary of [
  "user",
  "network",
  "branch",
  "entity",
  "permission",
  "unmount",
]) {
  test(`late success or rejection cannot settle storage after ${boundary} change`, async () => {
    for (const rejected of [false, true]) {
      let active = true;
      const pending = deferred<{ ok: true }>(),
        writes: string[] = [];
      const attempt = (async () => {
        try {
          const outcome = await currentCommandOutcome(
            () => pending.promise,
            () => active,
          );
          if (!outcome) return;
          writes.push("clear");
        } catch {
          writes.push("rejected");
        }
      })();
      active = false;
      if (rejected) pending.reject({ status: 409, code: "SLOT_CONFLICT" });
      else pending.resolve({ ok: true });
      await attempt;
      assert.deepEqual(writes, []);
    }
  });
}
test("current unknown outcome retries the same envelope and preserves errors", async () => {
  const request = {
      networkId: "1",
      branchId: "2",
      clientId: "3",
      sourceId: "4",
    },
    key = "exact-booking-key";
  const seen: unknown[] = [],
    failure = { status: 503, code: "WORKFLOW_EXECUTION_FAILED" };
  const send = async () => {
    seen.push({ request, key });
    throw failure;
  };
  for (let n = 0; n < 2; n++)
    await assert.rejects(
      currentCommandOutcome(send, () => true),
      (error) => error === failure,
    );
  assert.deepEqual(seen, [
    { request, key },
    { request, key },
  ]);
});
test("a disposed form never dispatches", async () => {
  assert.equal(
    await currentCommandOutcome(
      async () => {
        assert.fail("unexpected dispatch");
      },
      () => false,
    ),
    null,
  );
});
