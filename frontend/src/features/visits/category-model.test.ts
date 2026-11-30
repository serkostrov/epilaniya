import test from "node:test";
import assert from "node:assert/strict";
import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RecordData, RecordPage, Schema } from "@/lib/types";
import {
  canReadVisitCategories,
  loadVisitCategoryLabels,
  sameVisitCategories,
  selectableVisitCategory,
  VisitCategorySelection,
  visitCategoryIds,
} from "./category-model";
import { VisitCategoryChips } from "./visit-categories";
import { canEditVisitCategories } from "./edit-model";

const row: RecordData = {
  recordID: "10",
  module: "visit_categories",
  network_id: "1",
  branch_id: "2",
  revision: 1,
  name: "Повторный визит",
  active: false,
};
const page = (records: RecordData[]): RecordPage => ({
  records,
  total: records.length,
  offset: 0,
  limit: 100,
});
test("category IDs are unique exact string sets with explicit empty clearing", () => {
  assert.deepEqual(visitCategoryIds(undefined), []);
  assert.deepEqual(visitCategoryIds(["11", "2"]), ["2", "11"]);
  assert.equal(sameVisitCategories(["11", "2"], ["2", "11"]), true);
  for (const value of [
    ["2", "2"],
    ["0"],
    [2],
    "2",
    Array.from({ length: 51 }, (_, i) => String(i + 1)),
  ])
    assert.throws(() => visitCategoryIds(value));
});
test("current category labels are read without active filtering, safely scoped and never silently discarded", async () => {
  const records = await loadVisitCategoryLabels(
    "1",
    "2",
    ["10", "11"],
    async (path) => {
      const url = new URL(path, "http://test");
      assert.equal(url.searchParams.get("filter.branch_id"), "2");
      assert.equal(url.searchParams.has("filter.active"), false);
      assert.equal(url.searchParams.get("ids"), "10,11");
      return page([row]);
    },
  );
  assert.equal(records[0].active, false);
  const removed: string[] = [];
  const view = VisitCategoryChips({
    ids: ["10", "11"],
    records,
    onRemove: (id) => removed.push(id),
  });
  const markup = renderToStaticMarkup(view);
  assert.match(markup, /Повторный визит/);
  assert.match(markup, /Категория недоступна 2/);
  assert.equal((markup.match(/data-slot="badge"/g) ?? []).length, 2);
  assert.deepEqual(removed, []);
  function click(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (
        !isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)
      )
        return;
      child.props.onClick?.();
      click(child.props.children);
    });
  }
  click(view);
  assert.deepEqual(removed, ["10", "11"]);
  assert.doesNotMatch(
    renderToStaticMarkup(VisitCategoryChips({ ids: ["10"], records })),
    /<button/,
  );
  assert.match(
    renderToStaticMarkup(VisitCategoryChips({ ids: [], records })),
    /—/,
  );
});
test("labels reject foreign scope, duplicate, unexpected and partial payloads", async () => {
  for (const records of [
    [{ ...row, branch_id: "3" }],
    [{ ...row, network_id: "3" }],
    [{ ...row, module: "clients" }],
    [row, row],
    [{ ...row, recordID: "99" }],
    [{ ...row, name: "" }],
  ])
    await assert.rejects(
      loadVisitCategoryLabels("1", "2", ["10"], async () => page(records)),
    );
  await assert.rejects(
    loadVisitCategoryLabels("1", "2", ["10"], async () => ({
      ...page([row]),
      total: 2,
    })),
  );
});
test("new selection requires an active category, but an existing inactive category can be retained", async () => {
  await assert.rejects(
    selectableVisitCategory("1", "2", "10", [], async () => page([row])),
  );
  assert.deepEqual(
    await selectableVisitCategory("1", "2", "10", ["10"], async () =>
      page([row]),
    ),
    row,
  );
  await assert.rejects(
    selectableVisitCategory("1", "2", "10", ["10"], async () => page([])),
  );
  assert.equal(
    (
      await selectableVisitCategory("1", "2", "10", [], async () =>
        page([{ ...row, active: true }]),
      )
    ).recordID,
    "10",
  );
});
test("late option validation cannot change another editor and repeated pending selection sends once", async () => {
  let resolve!: (p: RecordPage) => void,
    calls = 0;
  const pending = new Promise<RecordPage>((done) => {
    resolve = done;
  });
  const session = new VisitCategorySelection("1", "2", [], async () => {
    calls++;
    return pending;
  });
  const first = session.choose("10");
  assert.deepEqual(await session.choose("11"), { ignored: true });
  session.stop();
  resolve(page([{ ...row, active: true }]));
  assert.deepEqual(await first, { ignored: true });
  assert.deepEqual(await session.choose("10"), { ignored: true });
  assert.equal(calls, 1);
});
test("old or unreadable runtime keeps the previous editor available without category controls", () => {
  const schema = {
    modules: [{ handle: "visit_categories" }],
    permissions: {
      actions: ["WF-05"],
      editableModules: [],
      readableModules: ["visit_categories"],
    },
    workflows: [
      {
        code: "WF-05",
        inputSchema: {
          properties: {
            mode: { enum: ["edit"] },
            patch: { properties: { categoryIds: { type: "array" } } },
          },
        },
      },
    ],
  } as unknown as Schema;
  assert.equal(canReadVisitCategories(schema), true);
  assert.equal(canEditVisitCategories(schema), true);
  assert.equal(canEditVisitCategories({ ...schema, modules: [] }), false);
  assert.equal(
    canEditVisitCategories({
      ...schema,
      permissions: { ...schema.permissions, readableModules: undefined },
    }),
    false,
  );
  assert.equal(
    canEditVisitCategories({
      ...schema,
      permissions: { ...schema.permissions, readableModules: [] },
    }),
    false,
  );
  assert.equal(
    canEditVisitCategories({
      ...schema,
      permissions: { ...schema.permissions, actions: [] },
    }),
    false,
  );
  assert.equal(
    canEditVisitCategories({
      ...schema,
      workflows: [
        {
          ...schema.workflows[0],
          inputSchema: { properties: { mode: { enum: ["edit"] } } },
        },
      ],
    }),
    false,
  );
});
