import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  recordListRequestScope,
  validateCursorRecordPage,
} from "@/features/records/record-list-cursor";

const PAGE_SIZE = 500;
const MAX_SCANS = 4;

export type CalendarVisitsRequest = Omit<
  Parameters<typeof recordListRequestScope>[0],
  "module" | "basePath"
> & {
  employeeId: string;
  resourceId: string;
  from: string;
  to: string;
};

export type CalendarVisitsSnapshot = {
  scope: string;
  records: RecordData[];
};

function visitsPath(request: CalendarVisitsRequest, cursor?: string) {
  return recordPath("visits", request.networkId, {
    "filter.branch_id": request.branchId,
    "filter.employee_id": request.employeeId,
    "filter.resource_id": request.resourceId,
    "from.calendar_end": request.from,
    "to.starts_at": request.to,
    projection:
      request.readableModules?.includes("visit_items") !== false &&
      request.readableModules?.includes("services") !== false
        ? "calendar_services"
        : undefined,
    pagination: "cursor",
    limit: PAGE_SIZE,
    sort: "starts_at",
    direction: "asc",
    cursor,
  });
}

export function calendarVisitsScope(request: CalendarVisitsRequest) {
  return recordListRequestScope({
    ...request,
    module: "visits",
    basePath: visitsPath(request),
  });
}

/** Publish only a complete, stable period; HTTP pages have separate DB snapshots. */
export async function loadCalendarVisits(
  request: CalendarVisitsRequest,
  read: (path: string) => Promise<CursorRecordPage> = api<CursorRecordPage>,
): Promise<CalendarVisitsSnapshot> {
  const from = Date.parse(request.from);
  const to = Date.parse(request.to);
  if (
    !request.userId ||
    !request.networkId ||
    !request.branchId ||
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from >= to
  )
    throw new Error("Некорректная область загрузки журнала");
  const scope = calendarVisitsScope(request);

  const scan = async () => {
    const records: RecordData[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      const page = validateCursorRecordPage(
        await read(visitsPath(request, cursor)),
        PAGE_SIZE,
      );
      pageCount += 1;
      for (const record of page.records) {
        const startsAt = Date.parse(String(record.starts_at));
        const endsAt =
          record.ends_at == null ? null : Date.parse(String(record.ends_at));
        if (
          record.module !== "visits" ||
          record.network_id !== request.networkId ||
          record.branch_id !== request.branchId ||
          (request.employeeId && record.employee_id !== request.employeeId) ||
          (request.resourceId && record.resource_id !== request.resourceId) ||
          typeof record.recordID !== "string" ||
          !/^\d+$/.test(record.recordID) ||
          !Number.isSafeInteger(record.revision) ||
          !Number.isFinite(startsAt) ||
          (endsAt !== null &&
            (!Number.isFinite(endsAt) || startsAt >= endsAt)) ||
          (endsAt ?? startsAt) < from ||
          startsAt >= to
        )
          throw new Error("Сервер вернул визит вне выбранной области журнала");
        if (seenIds.has(record.recordID))
          throw new Error(
            "Состав визитов изменился во время загрузки. Повторите запрос.",
          );
        seenIds.add(record.recordID);
        records.push(record);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor) {
        if (seenCursors.has(cursor))
          throw new Error("Страница журнала повторилась. Повторите запрос.");
        seenCursors.add(cursor);
      }
    } while (cursor);
    return { records, pageCount };
  };

  let previous: RecordData[] | undefined;
  for (let attempt = 0; attempt < MAX_SCANS; attempt++) {
    const { records: current, pageCount } = await scan();
    const prior = previous;
    // One page is already a complete DB snapshot; only multi-page reads can drift.
    if (
      pageCount === 1 ||
      (prior &&
        prior.length === current.length &&
        current.every(
          (record, index) =>
            record.recordID === prior[index].recordID &&
            record.revision === prior[index].revision &&
            JSON.stringify(record.service_names) ===
              JSON.stringify(prior[index].service_names),
        ))
    )
      return { scope, records: current };
    previous = current;
  }
  throw new Error(
    "Состав визитов меняется во время загрузки. Повторите запрос.",
  );
}
