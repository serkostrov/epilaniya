import test from "node:test";
import assert from "node:assert/strict";
import {
  reconciliationSummary,
  runScope,
} from "../src/features/finance/reconciliation-model";

test("saved reconciliation runs are bounded by their own branch scope", () => {
  const run = {
    kind: "policy_preview",
    scope_json: JSON.stringify({
      purpose: "reconciliation",
      branchIds: ["10", "20"],
    }),
  };
  assert.equal(runScope(run, "10").includesBranch, true);
  assert.equal(runScope(run, "30").includesBranch, false);
  assert.equal(runScope(run, "").includesBranch, true);
  assert.equal(
    runScope(
      {
        kind: "policy_preview",
        scope_json: { purpose: "reconciliation", branchIds: null },
      },
      "10",
    ).includesBranch,
    false,
  );
  assert.equal(
    runScope(
      {
        kind: "policy_preview",
        scope_json: { family: "commission", branchIds: ["10"] },
      },
      "10",
    ).isReconciliation,
    false,
  );
  assert.equal(
    runScope({ kind: "policy_preview", scope_json: "not json" }, "")
      .isReconciliation,
    false,
  );
});

test("missing or malformed saved financial totals never become zero", () => {
  assert.equal(reconciliationSummary({ result_summary_json: null }), null);
  assert.equal(
    reconciliationSummary({ result_summary_json: { ok: true } }),
    null,
  );
  assert.equal(
    reconciliationSummary({
      result_summary_json: { ok: true, issueCount: -1 },
    }),
    null,
  );
  assert.equal(
    reconciliationSummary({ result_summary_json: { ok: false, issueCount: 2 } })
      ?.issueCount,
    2,
  );
  assert.equal(
    reconciliationSummary({
      result_summary_json: JSON.stringify({ ok: true, issues: [] }),
    })?.issueCount,
    0,
  );
});
