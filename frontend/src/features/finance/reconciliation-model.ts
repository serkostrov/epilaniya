type RunShape = {
  kind?: unknown;
  scope_json?: unknown;
  result_summary_json?: unknown;
};

export function jsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function runScope(run: RunShape, branchId: string) {
  const scope = jsonObject(run.scope_json);
  const branches = Array.isArray(scope.branchIds)
    ? scope.branchIds.map(String)
    : null;
  return {
    isReconciliation:
      run.kind === "policy_preview" && scope.purpose === "reconciliation",
    includesBranch: !branchId || Boolean(branches?.includes(branchId)),
    branches,
  };
}

export function reconciliationSummary(run: RunShape) {
  const summary = jsonObject(run.result_summary_json);
  const count =
    summary.issueCount === undefined && Array.isArray(summary.issues)
      ? summary.issues.length
      : summary.issueCount;
  if (
    typeof summary.ok !== "boolean" ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    summary.ok !== (count === 0)
  )
    return null;
  return { ...summary, issueCount: count };
}
