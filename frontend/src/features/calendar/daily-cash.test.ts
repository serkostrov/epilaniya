import assert from "node:assert/strict";
import test from "node:test";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { branchDay, loadDailyCash, loadDailySales } from "./daily-cash";

const scope = JSON.stringify([
  "user-1",
  "network-1",
  "branch-1",
  "2026-09-28",
  "Europe/Moscow",
]);
const page = (records: RecordData[]): CursorRecordPage => ({
  records,
  limit: 500,
  hasMore: false,
  nextCursor: null,
});
const account = (id: string, kind: string): RecordData => ({
  recordID: id,
  revision: 1,
  module: "cash_accounts",
  network_id: "network-1",
  branch_id: "branch-1",
  kind,
});
const movement = (
  id: string,
  kind: string,
  accountId: string,
  amount: string,
  clientId?: string,
): RecordData => ({
  recordID: id,
  revision: 1,
  module: "money_movements",
  network_id: "network-1",
  cash_branch_id: "branch-1",
  cash_account_id: accountId,
  state: "posted",
  kind,
  amount_minor: amount,
  occurred_at: "2026-09-28T09:00:00Z",
  client_id: clientId,
});

test("branch-local day keeps the correct UTC interval across daylight saving", () => {
  assert.deepEqual(branchDay("2026-03-29", "Europe/Berlin"), {
    from: "2026-03-28T23:00:00Z",
    to: "2026-03-29T22:00:00Z",
  });
});

test("daily cash uses posted receipts less refunds and separates account kinds", async () => {
  const fetchPage = async (path: string) => {
    const url = new URL(path, "http://test.local");
    assert.equal(
      url.searchParams.get("filter.cash_branch_id") ?? "branch-1",
      "branch-1",
    );
    if (url.pathname.endsWith("/cash_accounts"))
      return page([account("cash-1", "cash"), account("bank-1", "bank")]);
    return page([
      movement("1", "receipt", "cash-1", "9007199254740993", "client-1"),
      movement("2", "receipt", "bank-1", "250", "client-1"),
      movement("3", "refund", "cash-1", "100", "client-1"),
      movement("4", "expense", "cash-1", "500"),
    ]);
  };
  const result = await loadDailyCash(scope, fetchPage);
  assert.equal(result.receiptsMinor, "9007199254741243");
  assert.equal(result.refundsMinor, "100");
  assert.equal(result.netMinor, "9007199254741143");
  assert.equal(result.cashNetMinor, "9007199254740893");
  assert.equal(result.noncashNetMinor, "250");
  assert.equal(result.payingClients, 1);
});

test("daily cash rejects an out-of-branch movement before showing a total", async () => {
  await assert.rejects(
    loadDailyCash(scope, async (path) =>
      path.includes("cash_accounts")
        ? page([account("cash-1", "cash")])
        : page([
            {
              ...movement("1", "receipt", "cash-1", "100"),
              cash_branch_id: "branch-2",
            },
          ]),
    ),
    /вне выбранного дня или филиала/,
  );
});

test("daily sales verifies line totals and keeps merchandise separate from cash", async () => {
  const sale: RecordData = {
    recordID: "sale-1",
    revision: 1,
    module: "sales",
    network_id: "network-1",
    branch_id: "branch-1",
    state: "posted",
    sold_at: "2026-09-28T09:00:00Z",
    total_minor: "2000",
  };
  const item = (id: string, kind: string, amount: string): RecordData => ({
    recordID: id,
    revision: 1,
    module: "sale_items",
    network_id: "network-1",
    sale_id: "sale-1",
    kind,
    final_amount_minor: amount,
    discount_minor: "0",
  });
  const result = await loadDailySales(scope, async (path) =>
    path.includes("sale_items")
      ? page([
          item("item-1", "retail", "700"),
          item("item-2", "package", "1300"),
        ])
      : page([sale]),
  );
  assert.equal(result.soldMinor, "2000");
  assert.equal(result.retailMinor, "700");
  assert.equal(result.packageMinor, "1300");
  assert.equal(result.certificateMinor, "0");
});
