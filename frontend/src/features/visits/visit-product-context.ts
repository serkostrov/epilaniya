import { legacyDisplayClientId } from "@/features/calendar/legacy-visit-presentation";
import { visitReferenceId } from "@/features/calendar/calendar-visit-model";
import type { RecordData } from "@/lib/types";

/** A source candidate never substitutes for an authorized client link. */
export function visitProductClientId(
  record: RecordData,
  networkId: string,
  branchId: string,
  allowedBranchIds: string[],
): string {
  if (
    !["visits", "legacy_visits"].includes(record.module) ||
    record.network_id !== networkId ||
    typeof record.branch_id !== "string" ||
    !allowedBranchIds.includes(record.branch_id) ||
    (branchId && record.branch_id !== branchId)
  )
    return "";
  const value =
    record.module === "legacy_visits"
      ? legacyDisplayClientId(record)
      : record.client_id;
  return visitReferenceId(value) ?? "";
}
