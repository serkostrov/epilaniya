import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage } from "@/lib/types";
import {
  validateCursorRecordPage,
  type CursorPageKey,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";

const LIST_PAGE_SIZE = 50;

export function leadListCursorPath(
  networkId: string,
  filters: { q: string; branch: string; owner: string; pipeline?: string },
  sort: { key: string; direction: "asc" | "desc" },
) {
  return recordPath("leads", networkId, {
    pagination: "cursor",
    limit: LIST_PAGE_SIZE,
    sort: sort.key,
    direction: sort.direction,
    q: filters.q,
    "filter.pipeline_code": filters.pipeline,
    "filter.branch_id": filters.branch,
    "filter.responsible_employee_id": filters.owner,
  });
}

export async function loadLeadListPage(
  [, scope, path]: CursorPageKey,
  read: (path: string) => Promise<CursorRecordPage> = api<CursorRecordPage>,
): Promise<ScopedCursorPage> {
  const query = new URLSearchParams(path.split("?")[1]);
  const page = validateCursorRecordPage(await read(path), LIST_PAGE_SIZE);
  const networkId = query.get("networkId");
  const branchId = query.get("filter.branch_id");
  const ownerId = query.get("filter.responsible_employee_id");
  if (
    page.records.some(
      (record) =>
        record.module !== "leads" ||
        record.network_id !== networkId ||
        (branchId && record.branch_id !== branchId) ||
        (ownerId && record.responsible_employee_id !== ownerId) ||
        typeof record.recordID !== "string" ||
        !/^\d+$/.test(record.recordID) ||
        !Number.isSafeInteger(record.revision),
    )
  )
    throw new Error("Сервер вернул сделку вне выбранной области");
  return { ...page, scope };
}
