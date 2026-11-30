import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";

type LeadVisitContext = {
  networkId: string;
  leadId: string;
  clientId: string;
  branchIds: readonly string[];
};

/** Load all visible linked visits; reject incomplete pages or a mismatched relation. */
export async function loadLeadVisits(
  context: LeadVisitContext,
  read: (path: string) => Promise<CursorRecordPage> = api,
): Promise<RecordData[]> {
  const records: RecordData[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  const allowedBranches = new Set(context.branchIds);
  let cursor: string | undefined;
  do {
    const page = validateCursorRecordPage(
      await read(
        recordPath("visits", context.networkId, {
          "filter.lead_id": context.leadId,
          pagination: "cursor",
          limit: 100,
          sort: "starts_at",
          direction: "desc",
          cursor,
        }),
      ),
      100,
    );
    for (const visit of page.records) {
      if (
        visit.module !== "visits" ||
        visit.network_id !== context.networkId ||
        String(visit.lead_id ?? "") !== context.leadId ||
        String(visit.client_id ?? "") !== context.clientId ||
        !allowedBranches.has(String(visit.branch_id ?? "")) ||
        !visit.recordID ||
        ids.has(visit.recordID)
      )
        throw new Error("Не удалось подтвердить связь записи со сделкой");
      ids.add(visit.recordID);
      records.push(visit);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && (cursors.has(cursor) || cursors.size >= 100))
      throw new Error("Не удалось полностью загрузить записи сделки");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return records;
}
