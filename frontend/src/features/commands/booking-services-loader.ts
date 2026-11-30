import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import {
  bookingServiceCatalog,
  popularBookingServices,
  type BookingService,
} from "./booking-services-model";

type Reader = (path: string) => Promise<CursorRecordPage>;
const PAGE_SIZE = 500;

type ReadScope = {
  networkId: string;
  module: string;
  filters?: Record<string, string>;
  ranges?: Record<string, string>;
  maxPages?: number;
};

/** Cursor pages are never presented as a complete catalogue after drift or truncation. */
export async function loadBookingRecords(scope: ReadScope, read: Reader = api) {
  const scan = async () => {
    const records: RecordData[] = [],
      ids = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined,
      pages = 0;
    do {
      const page = validateCursorRecordPage(
        await read(
          recordPath(scope.module, scope.networkId, {
            ...scope.filters,
            ...scope.ranges,
            pagination: "cursor",
            limit: PAGE_SIZE,
            cursor,
          }),
        ),
        PAGE_SIZE,
      );
      pages += 1;
      for (const record of page.records) {
        if (
          record.module !== scope.module ||
          record.network_id !== scope.networkId ||
          !/^\d+$/.test(record.recordID) ||
          !Number.isSafeInteger(record.revision) ||
          Object.entries(scope.filters ?? {}).some(
            ([field, expected]) =>
              String(record[field.slice("filter.".length)]) !== expected,
          ) ||
          Object.entries(scope.ranges ?? {}).some(([range, expected]) => {
            const separator = range.indexOf(".");
            const instant = Date.parse(
              String(record[range.slice(separator + 1)] ?? ""),
            );
            const bound = Date.parse(expected);
            return (
              !Number.isFinite(instant) ||
              !Number.isFinite(bound) ||
              (range.startsWith("from.") ? instant < bound : instant >= bound)
            );
          }) ||
          ids.has(record.recordID)
        )
          throw new Error("Состав услуг изменился. Повторите загрузку.");
        ids.add(record.recordID);
        records.push(record);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor) {
        if (cursors.has(cursor) || pages >= (scope.maxPages ?? 25))
          throw new Error(
            "Не удалось получить полный список. Повторите загрузку.",
          );
        cursors.add(cursor);
      }
    } while (cursor);
    return { records, pages };
  };
  let previous: RecordData[] | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await scan();
    if (
      current.pages === 1 ||
      (previous?.length === current.records.length &&
        current.records.every(
          (record, index) =>
            record.recordID === previous![index].recordID &&
            record.revision === previous![index].revision,
        ))
    )
      return current.records;
    previous = current.records;
  }
  throw new Error("Состав услуг меняется. Повторите загрузку.");
}

export type BookingCatalogRequest = {
  scope: string;
  networkId: string;
  branchId: string;
  employeeId: string;
  canReadPopularity: boolean;
  now?: number;
};
export type BookingCatalog = {
  scope: string;
  services: BookingService[];
  popular: BookingService[];
};

export async function loadBookingCatalog(
  request: BookingCatalogRequest,
  read: Reader = api,
): Promise<BookingCatalog> {
  const now = request.now ?? Date.now();
  const [services, offers, assignments, deliveries] = await Promise.all([
    loadBookingRecords(
      {
        networkId: request.networkId,
        module: "services",
        filters: { "filter.active": "true" },
      },
      read,
    ),
    loadBookingRecords(
      {
        networkId: request.networkId,
        module: "service_offers",
        filters: {
          "filter.branch_id": request.branchId,
          "filter.active": "true",
        },
      },
      read,
    ),
    request.employeeId
      ? loadBookingRecords(
          {
            networkId: request.networkId,
            module: "employee_services",
            filters: {
              "filter.branch_id": request.branchId,
              "filter.employee_id": request.employeeId,
              "filter.active": "true",
            },
          },
          read,
        )
      : null,
    request.employeeId && request.canReadPopularity
      ? loadBookingRecords(
          {
            networkId: request.networkId,
            module: "service_deliveries",
            filters: {
              "filter.branch_id": request.branchId,
              "filter.employee_id": request.employeeId,
            },
            ranges: {
              "from.occurred_at": new Date(now - 90 * 86400000).toISOString(),
              "to.occurred_at": new Date(now).toISOString(),
            },
            maxPages: 4,
          },
          read,
        ).catch(() => [])
      : [],
  ]);
  const catalog = bookingServiceCatalog(services, offers, assignments);
  // No verified, complete statistics means the ordinary catalogue, never a guessed ranking.
  const popular = popularBookingServices(catalog, deliveries);
  return { scope: request.scope, services: catalog, popular };
}
