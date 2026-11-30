export type TransitionCondition = {
  field: string;
  op: string;
  value?: unknown;
};

export function isBlankTransitionValue(value: unknown) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  );
}

export function conditionValueText(value: unknown) {
  if (typeof value === "string") return value;
  if (value === undefined) return "не задано";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Whether the current lead value requires an input before the transition. */
export function conditionNeedsInput(
  condition: TransitionCondition,
  sourceValue: unknown,
) {
  // WF-03 deliberately validates a fresh refusal for this transition. A reason
  // stored by a previous transition cannot satisfy the new request implicitly.
  if (
    condition.field === "refusal_reason_id" &&
    ["required", "equals"].includes(condition.op)
  )
    return true;
  if (condition.op === "required") return isBlankTransitionValue(sourceValue);
  if (condition.op === "equals")
    return (
      isBlankTransitionValue(sourceValue) || sourceValue !== condition.value
    );
  return false;
}

/** Validate the value entered for a condition that the lead did not satisfy. */
export function conditionInputMatches(
  condition: TransitionCondition,
  inputValue: unknown,
) {
  if (condition.op === "required") return !isBlankTransitionValue(inputValue);
  if (condition.op === "equals")
    return (
      !isBlankTransitionValue(inputValue) && inputValue === condition.value
    );
  return true;
}
