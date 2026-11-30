import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, saveRecord } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import {
  recordCreateContext,
  recordEditorStorageKey,
  RecordSaveSession,
  validRecordCreateContext,
} from "@/features/records/record-save-session";
import { recordFormSchema } from "@/features/records/record-editor";
import type { ModuleDefinition } from "@/lib/types";

const context = {
  userId: "7",
  networkId: "1",
  module: "visit_categories",
  branchId: "2",
};
const values = { name: "Повторный визит", code: "repeat", active: true };
const row: RecordData = {
  ...values,
  recordID: "10",
  module: "visit_categories",
  network_id: "1",
  branch_id: "2",
  revision: 1,
};
test("category settings form edits business values without offering immutable branch or network fields", () => {
  const module = {
    handle: "visit_categories",
    writeMode: "config",
    label: "Категории записей",
    fields: [
      {
        name: "network_id",
        label: "Сеть",
        logical_type: "R:networks",
        required: true,
        read_only: true,
      },
      {
        name: "branch_id",
        label: "Филиал",
        logical_type: "R:branches",
        required: true,
        read_only: true,
      },
      { name: "name", label: "Название", logical_type: "S", required: true },
      { name: "code", label: "Код", logical_type: "S", required: true },
      { name: "color", label: "Цвет", logical_type: "S" },
      { name: "active", label: "Активна", logical_type: "B", required: true },
    ],
  } as ModuleDefinition;
  for (const editing of [false, true]) {
    const schema = recordFormSchema(module, editing, "settings");
    assert.deepEqual(Object.keys(schema.properties!), [
      "name",
      "code",
      "color",
      "active",
    ]);
    assert.deepEqual(schema.required, ["name", "code", "active"]);
  }
});
test("saveRecord branch context is only sent on visit-category creation; other callers retain their request shape", async () => {
  const original = globalThis.fetch,
    calls: { path: string; method?: string; body: unknown }[] = [];
  globalThis.fetch = async (path, init) => {
    calls.push({
      path: String(path),
      method: init?.method,
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(row));
  };
  try {
    await saveRecord("visit_categories", "1", values, undefined, {
      branchId: "2",
    });
    assert.deepEqual(calls[0], {
      path: "/api/domain/v1/records/visit_categories?networkId=1",
      method: "POST",
      body: { values, branchId: "2" },
    });
    await saveRecord("visit_categories", "1", { name: "Изменено" }, row);
    assert.deepEqual(calls[1].body, {
      values: { name: "Изменено" },
      expectedRevision: 1,
    });
    await saveRecord("client_categories", "1", values);
    assert.deepEqual(calls[2].body, { values });
    assert.throws(() => saveRecord("visit_categories", "1", values), /филиал/);
    assert.throws(
      () =>
        saveRecord("client_categories", "1", values, undefined, {
          branchId: "2",
        }),
      /филиал/,
    );
    assert.throws(
      () => saveRecord("visit_categories", "1", values, row, { branchId: "2" }),
      /филиал/,
    );
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = original;
  }
});
test("uncertain creation is pinned to the original user/network/module/branch with explicit saved create context", () => {
  const key = recordEditorStorageKey(context);
  for (const change of [
    { userId: "8" },
    { networkId: "8" },
    { branchId: "8" },
    { module: "client_categories" },
    { recordId: "10" },
  ])
    assert.notEqual(recordEditorStorageKey({ ...context, ...change }), key);
  assert.deepEqual(recordCreateContext(context), { branchId: "2" });
  assert.equal(validRecordCreateContext({ branchId: "2" }, context), true);
  for (const saved of [
    undefined,
    { branchId: "3" },
    { branchId: "2", extra: true },
  ])
    assert.equal(validRecordCreateContext(saved, context), false);
  assert.equal(recordCreateContext({ ...context, recordId: "10" }), undefined);
  assert.equal(
    recordEditorStorageKey({ ...context, module: "services" }),
    "epilaniya:record-intent:v1:7:1:services:new",
  );
});
test("category creation validates its branch and independent readback before reporting success", async () => {
  const calls: unknown[] = [];
  const session = new RecordSaveSession(
    context,
    async (...args) => {
      calls.push(args);
      return row;
    },
    async (path) => {
      assert.equal(path, "/v1/records/visit_categories/10?networkId=1");
      return row;
    },
  );
  assert.deepEqual(await session.submit(values), { saved: row });
  assert.deepEqual(calls[0], [
    "visit_categories",
    "1",
    values,
    undefined,
    { branchId: "2" },
  ]);
  for (const patch of [
    { branch_id: "3" },
    { network_id: "3" },
    { recordID: "11" },
    { name: "Другое" },
    { revision: 0 },
  ]) {
    const invalid = new RecordSaveSession(
      context,
      async () => row,
      async () => ({ ...row, ...patch }),
    );
    await assert.rejects(
      invalid.submit(values),
      (error) => error instanceof ApiError && error.status === 502,
    );
  }
  const denied = new RecordSaveSession(
    context,
    async () => row,
    async () => {
      throw new ApiError(403, "ROLE_FORBIDDEN", "Нет доступа");
    },
  );
  await assert.rejects(
    denied.submit(values),
    (error) => error instanceof ApiError && error.status === 502,
  );
});

test("malformed category IDs fail as unknown outcomes without making a readback URL", async () => {
  for (const recordID of [
    "0",
    "01",
    "-1",
    "1/other?networkId=2",
    "1#fragment",
    "9223372036854775808",
    1,
    null,
    undefined,
  ]) {
    let reads = 0;
    const session = new RecordSaveSession(
      context,
      async () => ({ ...row, recordID }) as RecordData,
      async () => {
        reads++;
        return row;
      },
    );
    await assert.rejects(
      session.submit(values),
      (error) => error instanceof ApiError && error.status === 502,
    );
    assert.equal(reads, 0);
  }
});
test("late save or readback after user/network/branch/entity disposal never reports into another editor", async () => {
  for (const step of ["save", "read"]) {
    let resolve!: (r: RecordData) => void,
      reads = 0,
      sends = 0;
    const deferred = new Promise<RecordData>((done) => {
      resolve = done;
    });
    const session = new RecordSaveSession(
      context,
      async () => {
        sends++;
        return step === "save" ? deferred : row;
      },
      async () => {
        reads++;
        return deferred;
      },
    );
    const pending = session.submit(values);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(await session.submit(values), { ignored: true });
    session.stop();
    resolve(row);
    assert.deepEqual(await pending, { ignored: true });
    assert.equal(sends, 1);
    if (step === "save") assert.equal(reads, 0);
  }
});
test("editing cannot move a category or send a create-only branch envelope", async () => {
  const calls: unknown[] = [];
  const updated = { ...row, revision: 2, name: "Изменено" };
  const session = new RecordSaveSession(
    { ...context, recordId: "10" },
    async (...args) => {
      calls.push(args);
      return updated;
    },
    async () => updated,
  );
  await assert.rejects(
    session.submit({ name: "Изменено" }, { ...row, branch_id: "3" }),
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await session.submit({ name: "Изменено" }, row), {
    saved: updated,
  });
  assert.equal((calls[0] as unknown[])[4], undefined);
});
