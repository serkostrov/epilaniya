import assert from "node:assert/strict";
import test from "node:test";
import {
  conditionInputMatches,
  conditionNeedsInput,
} from "./lead-transition-conditions";

test("required condition treats whitespace as blank", () => {
  const condition = { field: "note", op: "required" };
  assert.equal(conditionNeedsInput(condition, "   "), true);
  assert.equal(conditionNeedsInput(condition, "Комментарий"), false);
  assert.equal(conditionInputMatches(condition, "  "), false);
  assert.equal(conditionInputMatches(condition, "Комментарий"), true);
});

test("equals condition requests a mismatched value and accepts the exact value", () => {
  const condition = { field: "note", op: "equals", value: "Готово" };
  assert.equal(conditionNeedsInput(condition, ""), true);
  assert.equal(conditionNeedsInput(condition, "Другое"), true);
  assert.equal(conditionNeedsInput(condition, "Готово"), false);
  assert.equal(conditionInputMatches(condition, "Другое"), false);
  assert.equal(conditionInputMatches(condition, "Готово"), true);
});

test("a stored refusal from a previous transition still requires fresh confirmation", () => {
  assert.equal(
    conditionNeedsInput({ field: "refusal_reason_id", op: "required" }, "70"),
    true,
  );
  assert.equal(
    conditionNeedsInput(
      { field: "refusal_reason_id", op: "equals", value: "70" },
      "70",
    ),
    true,
  );
});
