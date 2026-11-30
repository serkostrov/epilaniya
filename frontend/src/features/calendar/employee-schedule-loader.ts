import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";

export async function loadScheduleIntervals(
  networkId: string,
  branchId: string,
  from: string,
  to: string,
  employeeId?: string,
) {
  const records: RecordData[] = [];
  const ids = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await api<CursorRecordPage>(
        recordPath("work_intervals", networkId, {
          "filter.branch_id": branchId,
          ...(employeeId ? { "filter.employee_id": employeeId } : {}),
          "from.ends_at": from,
          "to.starts_at": to,
          pagination: "cursor",
          limit: 100,
          sort: "starts_at",
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (
        record.module !== "work_intervals" ||
        record.network_id !== networkId ||
        record.branch_id !== branchId ||
        (employeeId && record.employee_id !== employeeId) ||
        ids.has(record.recordID) ||
        !Number.isFinite(Date.parse(String(record.starts_at))) ||
        !Number.isFinite(Date.parse(String(record.ends_at)))
      )
        throw Error(
          "Расписание изменилось во время загрузки. Перечитайте интервалы.",
        );
      ids.add(record.recordID);
      records.push(record);
    }
    if (records.length > 10000)
      throw Error("Слишком много интервалов. Уточните период или сотрудника.");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw Error("Не удалось полностью прочитать расписание.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
