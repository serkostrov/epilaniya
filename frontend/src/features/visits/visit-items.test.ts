import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  loadVisitItems,
  VisitItemsTable,
  VisitItemsCards,
} from "./visit-items";
const item = (id: number): RecordData => ({
  recordID: String(id),
  module: "visit_items",
  network_id: "1",
  visit_id: "2",
  revision: 1,
  service_id: null,
  name_snapshot: "Массаж",
  quantity: null,
  duration_minutes: null,
  base_unit_price_minor: "250000",
  final_amount_minor: "200000",
});
const page = (
  records: RecordData[],
  nextCursor: string | null = null,
): CursorRecordPage => ({
  records,
  limit: 100,
  hasMore: Boolean(nextCursor),
  nextCursor,
});
test("item table preserves known integer amounts and leaves unknown quantity and duration empty", () => {
  for (const Component of [VisitItemsTable, VisitItemsCards]) {
    const markup = renderToStaticMarkup(
      createElement(Component, {
        items: [
          item(1),
          {
            ...item(2),
            name_snapshot: "Без суммы",
            base_unit_price_minor: null,
            final_amount_minor: null,
          },
        ],
      }),
    );
    assert.match(markup, /Массаж/);
    assert.match(markup, /2 500,00 ₽/);
    assert.match(markup, /2 000,00 ₽/);
    assert.equal((markup.match(/>—</g) ?? []).length, 6);
    assert.doesNotMatch(markup, /NaN|undefined|null/);
  }
});
test("items follow cursor pages and reject duplicates or records outside the visit", async () => {
  let calls = 0;
  const records = await loadVisitItems("1", "2", async (path) => {
    const query = new URL(path, "http://localhost").searchParams;
    assert.equal(query.get("filter.visit_id"), "2");
    return ++calls === 1
      ? page(
          Array.from({ length: 100 }, (_, index) => item(index + 1)),
          "next",
        )
      : page([item(101)]);
  });
  assert.equal(records.length, 101);
  for (const row of [
    { ...item(1), visit_id: "3" },
    { ...item(1), network_id: "3" },
  ])
    await assert.rejects(loadVisitItems("1", "2", async () => page([row])));
  calls = 0;
  await assert.rejects(
    loadVisitItems("1", "2", async () =>
      ++calls === 1
        ? page(
            Array.from({ length: 100 }, (_, index) => item(index + 1)),
            "next",
          )
        : page([item(1)]),
    ),
  );
});
