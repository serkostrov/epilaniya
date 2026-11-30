"use client";

import type { RecordData } from "@/lib/types";
import { TaskList } from "./task-list";

/** Task actions reused by a lead sheet. The lead relation is server-scoped. */
export function LeadTasks({
  lead,
  onChanged,
}: {
  lead: RecordData;
  onChanged?: () => void;
}) {
  const leadId = String(lead.recordID);
  return (
    <TaskList
      embedded
      showCreate
      fixedFilters={{ "filter.lead_id": leadId }}
      context={{
        leadId,
        clientId: lead.client_id ? String(lead.client_id) : undefined,
        branchId: lead.branch_id ? String(lead.branch_id) : undefined,
      }}
      onChanged={onChanged}
    />
  );
}
