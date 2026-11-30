import test from "node:test";
import assert from "node:assert/strict";
import { joinCashSummary, type CashSummary } from "./cash-status-model";
import type { RecordData } from "@/lib/types";
const row = (id: string, branch: string) =>
  ({
    recordID: id,
    module: "cash_accounts",
    branch_id: branch,
    revision: 1,
  }) as RecordData;
const summary = {
  networkId: "n",
  branchId: null,
  total_minor: "-12",
  accounts: [{ accountId: "a", branchId: "b", balance_minor: "-12" }],
};
test("cash balances join by account and branch and retain negative integer amounts", () => {
  assert.equal(
    joinCashSummary(
      summary,
      [row("a", "b")],
      "n",
      "",
      new Set(["b"]),
      true,
    ).get("a")?.balance_minor,
    "-12",
  );
});
test("cash rejects absent, wrong-branch, malformed and cross-scope balances", () => {
  const cases: [CashSummary, RecordData[], string[]][] = [
    [summary, [row("x", "b")], ["b"]],
    [summary, [row("a", "c")], ["b", "c"]],
    [
      {
        ...summary,
        accounts: [{ ...summary.accounts[0], balance_minor: "1.2" }],
      },
      [row("a", "b")],
      ["b"],
    ],
    [summary, [row("a", "b")], ["c"]],
  ];
  for (const [value, records, branches] of cases)
    assert.throws(() =>
      joinCashSummary(value, records, "n", "", new Set(branches), true),
    );
});
test("partial directory pages may match but completed pages must include all accounts", () => {
  assert.doesNotThrow(() =>
    joinCashSummary(summary, [], "n", "", new Set(["b"]), false),
  );
  assert.throws(() =>
    joinCashSummary(summary, [], "n", "", new Set(["b"]), true),
  );
});
