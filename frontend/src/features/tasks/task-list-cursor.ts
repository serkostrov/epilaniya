import { recordPath } from "@/lib/api";

export function taskCursorPath({
  networkId,
  branchId,
  fixedFilters,
  assignee = "",
  limit,
  q,
  sort,
  direction,
}: {
  networkId: string;
  branchId: string;
  fixedFilters: Record<string, string>;
  assignee?: string;
  limit: number;
  q: string;
  sort: string;
  direction: "asc" | "desc";
}) {
  const query: Record<string, string | number> = {
    ...Object.fromEntries(
      Object.entries(fixedFilters)
        .filter(([key]) => !["networkId", "offset", "cursor"].includes(key))
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
    limit,
    pagination: "cursor",
    q,
    sort,
    direction,
  };
  if (assignee && !fixedFilters["filter.assigned_to"])
    query["filter.assigned_to"] = assignee;
  if (
    !fixedFilters["filter.lead_id"] &&
    !fixedFilters["filter.branch_id"] &&
    branchId
  )
    query["filter.branch_id"] = branchId;
  return recordPath("sales_tasks", networkId, query);
}
