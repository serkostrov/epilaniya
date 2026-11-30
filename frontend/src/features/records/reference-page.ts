import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "./record-list-cursor";
import { referenceIds } from "./reference-options";

export const REFERENCE_PAGE_SIZE = 40;
export type ReferencePosition = { chunk: number; cursor: string | null };
export type ReferencePage = {
  scope: string;
  records: RecordData[];
  next: ReferencePosition | null;
};

/** Read only server-authorized records, preserving an optional list of allowed IDs. */
export async function readReferencePage(
  context: {
    module: string;
    networkId: string;
    allowedIds?: readonly string[];
    query: string;
    filters: Record<string, string>;
    scope: string;
  },
  position: ReferencePosition = { chunk: 0, cursor: null },
  read: (path: string) => Promise<CursorRecordPage> = api,
): Promise<ReferencePage> {
  const allowed =
    context.allowedIds === undefined
      ? undefined
      : referenceIds(context.allowedIds);
  const chunkCount = allowed ? Math.ceil(allowed.length / 100) : 1;
  let { chunk, cursor } = position;
  if (
    !Number.isSafeInteger(chunk) ||
    chunk < 0 ||
    chunk > chunkCount ||
    (chunk === chunkCount && cursor)
  )
    throw new Error("Не удалось проверить страницу списка");
  while (chunk < chunkCount) {
    const ids = allowed?.slice(chunk * 100, (chunk + 1) * 100);
    const page = validateCursorRecordPage(
      await read(
        recordPath(context.module, context.networkId, {
          ...context.filters,
          ids: ids?.join(","),
          q: context.query,
          pagination: "cursor",
          limit: REFERENCE_PAGE_SIZE,
          sort: "recordID",
          direction: "asc",
          cursor: cursor ?? undefined,
        }),
      ),
      REFERENCE_PAGE_SIZE,
    );
    const seen = new Set<string>();
    if (
      page.records.some((record) => {
        if (
          !record.recordID ||
          seen.has(record.recordID) ||
          (ids && !ids.includes(record.recordID))
        )
          return true;
        seen.add(record.recordID);
        return false;
      }) ||
      (page.hasMore && page.nextCursor === cursor)
    )
      throw new Error("Не удалось проверить список доступных записей");
    const next = page.hasMore
      ? { chunk, cursor: page.nextCursor }
      : chunk + 1 < chunkCount
        ? { chunk: chunk + 1, cursor: null }
        : null;
    if (page.records.length || !next)
      return { scope: context.scope, records: page.records, next };
    ({ chunk, cursor } = next);
  }
  return { scope: context.scope, records: [], next: null };
}
