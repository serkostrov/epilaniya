import test from "node:test";
import assert from "node:assert/strict";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { loadCalendarArchivePeriod } from "./calendar-page";

const scope = JSON.stringify([
  "user-1",
  "network-1",
  "branch-1",
  "2026-09-26",
  "2026-09-27",
]);
const row = (number: number, revision = 1): RecordData => ({
  recordID: String(number),
  module: "legacy_visits",
  revision,
  network_id: "network-1",
  branch_id: "branch-1",
  starts_at_local: "2026-09-26T12:00:00",
  effective_starts_at_local: "2026-09-26T12:00:00",
});
const firstPage = Array.from({ length: 500 }, (_, index) => row(index + 1));
const page = (
  records: RecordData[],
  nextCursor: string | null,
): CursorRecordPage => ({
  records,
  limit: 500,
  hasMore: nextCursor !== null,
  nextCursor,
});

test("calendar period uses scoped cursor pages, preserves ties, and counts a stable result", async () => {
  const paths: string[] = [];
  const result = await loadCalendarArchivePeriod(scope, async (path) => {
    paths.push(path);
    return paths.length % 2
      ? page(firstPage, "next-page")
      : page([row(501)], null);
  });
  assert.equal(result.scope, scope);
  assert.equal(result.total, 501);
  assert.equal(
    new Set(result.records.map((record) => record.recordID)).size,
    501,
  );
  assert.equal(paths.length, 4); // Two matching scans, each with two pages.
  for (const [index, path] of paths.entries()) {
    const url = new URL(path, "http://localhost");
    assert.equal(url.pathname, "/v1/records/legacy_visits");
    assert.equal(url.searchParams.get("networkId"), "network-1");
    assert.equal(url.searchParams.get("filter.branch_id"), "branch-1");
    assert.equal(url.searchParams.get("from.visit_date_local"), "2026-09-26");
    assert.equal(url.searchParams.get("to.visit_date_local"), "2026-09-27");
    assert.equal(url.searchParams.get("sort"), "starts_at_local");
    assert.equal(url.searchParams.get("pagination"), "cursor");
    assert.equal(url.searchParams.get("limit"), "500");
    assert.equal(url.searchParams.has("offset"), false);
    assert.equal(
      url.searchParams.get("cursor"),
      index % 2 ? "next-page" : null,
    );
  }
});

test("a row moved before the cursor without duplication is recovered by a matching scan", async () => {
  let request = 0;
  const result = await loadCalendarArchivePeriod(scope, async () => {
    const index = request++;
    if (index % 2 === 0) return page(firstPage, "next-page");
    return page(index === 1 ? [row(502)] : [row(501), row(502)], null);
  });
  assert.equal(request, 6);
  assert.equal(result.total, 502);
  assert.deepEqual(
    result.records.slice(-2).map((record) => record.recordID),
    ["501", "502"],
  );
});

test("a duplicate at a moved cursor boundary invalidates that scan", async () => {
  let request = 0;
  const result = await loadCalendarArchivePeriod(scope, async () => {
    const index = request++;
    if (index % 2 === 0) return page(firstPage, "next-page");
    return page(index === 1 ? [row(500), row(501)] : [row(501)], null);
  });
  assert.equal(request, 6);
  assert.equal(result.total, 501);
  assert.equal(
    result.records.filter((record) => record.recordID === "500").length,
    1,
  );
});

test("continually changing revisions fail instead of returning an incomplete period", async () => {
  let request = 0;
  await assert.rejects(
    loadCalendarArchivePeriod(scope, async () => {
      const revision = request++ + 1;
      return page([row(1, revision)], null);
    }),
    /Состав записей меняется/,
  );
  assert.equal(request, 4);
});

test("records outside the requested network, branch, or effective date are rejected", async () => {
  for (const changed of [
    { network_id: "network-2" },
    { branch_id: "branch-2" },
    { effective_starts_at_local: "2026-09-27T09:00:00" },
  ]) {
    await assert.rejects(
      loadCalendarArchivePeriod(scope, async () =>
        page([{ ...row(1), ...changed }], null),
      ),
      /вне выбранного периода/,
    );
  }
});
