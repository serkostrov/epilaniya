import { api, recordPath } from "@/lib/api";
import type { RecordData, RecordPage, Schema } from "@/lib/types";
import { referenceIds } from "@/features/records/reference-options";

export type CalendarReferenceRequest = {
  userId: string;
  networkId: string;
  branchId: string;
  module: "clients" | "employees";
  ids: string[];
  schema: Schema;
};
export type CalendarReferenceSnapshot = {
  scope: string;
  labels: Record<string, string>;
  records: RecordData[];
};

export function calendarReferenceScope(request: CalendarReferenceRequest) {
  return JSON.stringify([
    request.userId,
    request.networkId,
    request.branchId,
    request.module,
    referenceIds(request.ids),
    request.schema.actor,
    request.schema.permissions,
    request.schema.modules.map((module) => module.handle).sort(),
  ]);
}

/** Read only referenced entities, including inactive staff, with complete ID chunks. */
export async function loadCalendarReferenceLabels(
  request: CalendarReferenceRequest,
  read: (path: string) => Promise<RecordPage> = api<RecordPage>,
): Promise<CalendarReferenceSnapshot> {
  if (
    !request.userId ||
    !/^[1-9]\d*$/.test(request.networkId) ||
    !/^[1-9]\d*$/.test(request.branchId) ||
    request.schema.actor.networkId !== request.networkId
  )
    throw new Error("Некорректная область загрузки имён календаря.");
  const ids = referenceIds(request.ids);
  const scope = calendarReferenceScope(request);
  const readable =
    request.schema.modules.some((module) => module.handle === request.module) &&
    (!request.schema.permissions.readableModules ||
      request.schema.permissions.readableModules.includes(request.module));
  if (!readable || !ids.length) return { scope, labels: {}, records: [] };
  const chunks = Array.from(
    { length: Math.ceil(ids.length / 100) },
    (_, index) => ids.slice(index * 100, (index + 1) * 100),
  );
  const pages = await Promise.all(
    chunks.map(async (chunk) => {
      const page = await read(
        recordPath(request.module, request.networkId, {
          ids: chunk.join(","),
          limit: 100,
        }),
      );
      const seen = new Set<string>();
      if (
        !Array.isArray(page.records) ||
        !Number.isSafeInteger(page.total) ||
        page.total !== page.records.length ||
        page.offset !== 0 ||
        page.limit !== 100 ||
        page.records.length > chunk.length
      )
        throw new Error(
          "Имена календаря загружены не полностью. Повторите загрузку.",
        );
      for (const record of page.records) {
        if (
          record.module !== request.module ||
          record.network_id !== request.networkId ||
          !chunk.includes(record.recordID) ||
          seen.has(record.recordID)
        )
          throw new Error(
            "Имена календаря не соответствуют выбранному контексту.",
          );
        seen.add(record.recordID);
      }
      return page.records;
    }),
  );
  const records = pages.flat();
  const labels = Object.fromEntries(
    records.map((record) => [
      record.recordID,
      typeof record.full_name === "string" ? record.full_name.trim() : "",
    ]),
  );
  return { scope, labels, records };
}
