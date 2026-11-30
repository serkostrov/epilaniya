import assert from "node:assert/strict";
import test from "node:test";
import { readReferencePage, type ReferencePosition } from "./reference-page";
import type { CursorRecordPage } from "@/lib/types";

const context = {
  module: "employees",
  networkId: "1",
  query: "",
  filters: { "filter.status": "active" },
  scope: "actor-1/branch-1",
};
const ids = Array.from({ length: 215 }, (_, i) => String(i + 1));
const record = (recordID: string) => ({
  recordID,
  module: "employees",
  revision: 1,
});
function reader(paths: string[], matching = ids) {
  return async (path: string): Promise<CursorRecordPage> => {
    paths.push(path);
    const p = new URLSearchParams(path.split("?")[1]);
    const allowed = p.has("ids")
      ? new Set(p.get("ids")!.split(","))
      : undefined;
    const data = matching.filter((id) => !allowed || allowed.has(id));
    const start = Number(p.get("cursor") ?? 0);
    const limit = Number(p.get("limit"));
    return {
      records: data.slice(start, start + limit).map(record),
      limit,
      hasMore: start + limit < data.length,
      nextCursor: start + limit < data.length ? String(start + limit) : null,
    };
  };
}

test("multiple pages preserve the permitted IDs and branch filters", async () => {
  const paths: string[] = [];
  const collected: string[] = [];
  let next: ReferencePosition | null = { chunk: 0, cursor: null };
  while (next) {
    const page = await readReferencePage(
      { ...context, allowedIds: ids },
      next,
      reader(paths),
    );
    collected.push(...page.records.map((item) => item.recordID));
    next = page.next;
  }
  assert.deepEqual(collected, ids);
  for (const path of paths) {
    const p = new URLSearchParams(path.split("?")[1]);
    assert.equal(p.get("filter.status"), "active");
    assert.equal(p.get("pagination"), "cursor");
    assert.equal(p.get("limit"), "40");
    assert.ok(p.get("ids")!.split(",").length <= 100);
  }
});

test("search skips chunks without matches and returns only allowed matches", async () => {
  const paths: string[] = [];
  const page = await readReferencePage(
    { ...context, query: "Аида", allowedIds: ids },
    undefined,
    reader(paths, ["205"]),
  );
  assert.deepEqual(
    page.records.map((item) => item.recordID),
    ["205"],
  );
  assert.equal(page.next, null);
  assert.equal(paths.length, 3);
  assert.ok(
    paths.every(
      (path) => new URLSearchParams(path.split("?")[1]).get("q") === "Аида",
    ),
  );
});

test("unrestricted lists use scoped server cursor pages without a fixed 40-item ceiling", async () => {
  const paths: string[] = [];
  const first = await readReferencePage(
    context,
    undefined,
    reader(paths, ids.slice(0, 80)),
  );
  const second = await readReferencePage(
    context,
    first.next!,
    reader(paths, ids.slice(0, 80)),
  );
  assert.equal(first.records.length, 40);
  assert.equal(second.records.length, 40);
  assert.equal(second.next, null);
  assert.ok(
    paths.every((path) => !new URLSearchParams(path.split("?")[1]).has("ids")),
  );
});

test("empty scope never requests unrestricted data; foreign rows and invalid pages fail closed", async () => {
  let called = false;
  const page = await readReferencePage(
    { ...context, allowedIds: [] },
    undefined,
    async () => {
      called = true;
      throw Error();
    },
  );
  assert.equal(called, false);
  assert.deepEqual(page.records, []);
  await assert.rejects(
    readReferencePage(
      { ...context, allowedIds: ["1"] },
      undefined,
      async () => ({
        records: [record("2")],
        limit: 40,
        hasMore: false,
        nextCursor: null,
      }),
    ),
    /проверить/,
  );
  await assert.rejects(
    readReferencePage(context, undefined, async () => ({
      records: [],
      limit: 40,
      hasMore: true,
      nextCursor: "bad",
    })),
    /некорректную/,
  );
  await assert.rejects(
    readReferencePage(context, { chunk: 0, cursor: "same" }, async () => ({
      records: ids.slice(0, 40).map(record),
      limit: 40,
      hasMore: true,
      nextCursor: "same",
    })),
    /проверить/,
  );
});
