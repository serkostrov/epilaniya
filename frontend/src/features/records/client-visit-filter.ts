export function canFilterClientVisits(readableModules?: string[]) {
  return (
    !readableModules ||
    ["visits", "lifecycle_states", "branches"].every(
      (handle) => readableModules.includes(handle),
    )
  );
}

/** Keep URL values intact: permission and parameter validation belong to the server. */
export function clientVisitQuery(
  module: string,
  filters: Record<string, string>,
) {
  return module === "clients"
    ? {
        visitHistory: filters.visitHistory || undefined,
        withoutFuture: filters.withoutFuture || undefined,
        ...(filters.visitHistory || filters.withoutFuture
          ? { projection: "visit_records" }
          : {}),
      }
    : {};
}
