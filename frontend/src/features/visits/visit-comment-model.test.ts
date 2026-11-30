import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { ApiError } from "@/lib/api";
import type { JsonSchema, RecordData } from "@/lib/types";
import {
  VisitCommentSession,
  visitCommentRequest,
} from "./visit-comment-model";
const schema = WORKFLOW_INPUT_SCHEMAS["WF-05"] as JsonSchema;
const context = {
  userId: "7",
  networkId: "1",
  branchId: "2",
  record: {
    module: "visits",
    recordID: "10",
    revision: 3,
    network_id: "1",
    branch_id: "2",
    note: "",
  },
};
function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
const saved = (request: Record<string, unknown>): RecordData => ({
  ...context.record,
  revision: Number(request.expectedRevision) + 1,
  note: (request.patch as { note: string }).note,
});
test("comment is metadata-only with reason and exact revision", () => {
  assert.deepEqual(visitCommentRequest(context, "Драфт", schema), {
    networkId: "1",
    mode: "edit",
    visitId: "10",
    expectedRevision: 3,
    reason: "Изменение комментария к записи",
    patch: { note: "Драфт" },
  });
});
test("unknown note keeps exact key/body despite changed input and newer external record", async () => {
  const calls: { body: Record<string, unknown>; key: string }[] = [];
  let count = 0;
  const session = new VisitCommentSession(
    context,
    schema,
    storage(),
    async (_, body, key) => {
      calls.push({ body: structuredClone(body), key });
      if (!count++) throw new ApiError(503, "TEMPORARY", "Offline");
      return { ok: true, workflow: "WF-05", result: { visit: saved(body) } };
    },
    async () => saved(calls[0].body),
  );
  await session.save("Первый");
  session.acceptFresh({ ...context.record, revision: 4, note: "Чужое" });
  assert.equal(session.note, "");
  const result = await session.save("Другой");
  assert.ok("record" in result);
  assert.deepEqual(calls[1], calls[0]);
});
test("confirmed 409 preserves draft caller input; explicit reread enables fresh key/revision", async () => {
  const calls: { body: Record<string, unknown>; key: string }[] = [];
  let count = 0;
  const session = new VisitCommentSession(
    context,
    schema,
    storage(),
    async (_, body, key) => {
      calls.push({ body, key });
      if (!count++) throw new ApiError(409, "REVISION_CONFLICT", "Changed");
      return { ok: true, workflow: "WF-05", result: { visit: saved(body) } };
    },
    async () =>
      count === 1
        ? { ...context.record, revision: 4, note: "Чужой" }
        : saved(calls[1].body),
  );
  await session.save("Мой драфт");
  assert.equal(session.conflict, true);
  await session.save("Мой драфт");
  assert.equal(calls.length, 1);
  assert.equal((await session.refreshForRetry())?.revision, 4);
  assert.ok("record" in (await session.save("Мой драфт")));
  assert.notEqual(calls[0].key, calls[1].key);
  assert.equal(calls[1].body.expectedRevision, 4);
  assert.deepEqual(calls[1].body.patch, { note: "Мой драфт" });
});
test("unknown non-note edit blocks comment; foreign refresh never changes context", async () => {
  const store = storage();
  const session = new VisitCommentSession(context, schema, store, async () => {
    throw new ApiError(503, "TEMPORARY", "Offline");
  });
  await session.session.submit({
    ...visitCommentRequest(context, "", schema),
    patch: { endsAt: null },
  });
  const restored = new VisitCommentSession(context, schema, store);
  assert.equal(restored.foreignUnknown, true);
  assert.ok("error" in (await restored.save("Драфт")));
  const isolated = new VisitCommentSession(context, schema, storage());
  assert.throws(
    () =>
      isolated.acceptFresh({ ...context.record, recordID: "11", revision: 4 }),
    /Принадлежность/,
  );
});
test("stopped comment ignores late completion", async () => {
  let resolve!: (value: never) => void;
  const session = new VisitCommentSession(
    context,
    schema,
    storage(),
    async () =>
      new Promise((yes) => {
        resolve = yes;
      }),
  );
  const request = visitCommentRequest(context, "Драфт", schema);
  const pending = session.save("Драфт");
  session.stop();
  resolve({
    ok: true,
    workflow: "WF-05",
    result: { visit: saved(request) },
  } as never);
  assert.deepEqual(await pending, { ignored: true });
});
