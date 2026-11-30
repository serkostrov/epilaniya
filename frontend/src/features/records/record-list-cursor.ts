import type { CursorRecordPage, RecordData } from "@/lib/types";

export type ScopedCursorPage = CursorRecordPage & { scope: string };
export type CursorPageKey = readonly ["record-list-cursor", string, string];

export function recordListRequestScope(context: {
  userId: string;
  networkId: string;
  branchId: string;
  module: string;
  timeZone: string;
  basePath: string;
  actorBranches: string[];
  actorRoles: string[];
  actorEmployeeId?: string;
  actorSuperuser: boolean;
  readableModules?: string[];
}) {
  return JSON.stringify([
    context.userId,
    context.networkId,
    context.branchId,
    context.module,
    context.timeZone,
    context.basePath,
    [...context.actorBranches].sort(),
    [...context.actorRoles].sort(),
    context.actorEmployeeId ?? null,
    context.actorSuperuser,
    context.readableModules ? [...context.readableModules].sort() : null,
  ]);
}

export const recordListSelectionScope = (
  requestScope: string,
  immediateFilters: string,
) => JSON.stringify([requestScope, immediateFilters]);

export function cursorRecordPageKey(
  scope: string,
  basePath: string,
  index: number,
  previous: ScopedCursorPage | null,
): CursorPageKey | null {
  if (index === 0) return ["record-list-cursor", scope, basePath];
  if (
    !previous ||
    previous.scope !== scope ||
    !previous.hasMore ||
    !previous.nextCursor
  )
    return null;
  return [
    "record-list-cursor",
    scope,
    `${basePath}&cursor=${encodeURIComponent(previous.nextCursor)}`,
  ];
}

export function validateCursorRecordPage(
  page: CursorRecordPage,
  expectedLimit: number,
) {
  if (
    !Array.isArray(page.records) ||
    page.limit !== expectedLimit ||
    page.records.length > expectedLimit ||
    typeof page.hasMore !== "boolean" ||
    (page.hasMore &&
      (page.records.length !== expectedLimit ||
        typeof page.nextCursor !== "string" ||
        !page.nextCursor)) ||
    (!page.hasMore && page.nextCursor !== null)
  )
    throw new Error("Сервер вернул некорректную страницу списка");
  return page;
}

export function collectCursorRecords(
  pages: ScopedCursorPage[] | undefined,
  scope: string,
): { records: RecordData[]; hasMore: boolean; unstable: boolean } {
  if (!pages?.length || pages.some((page) => page.scope !== scope))
    return { records: [], hasMore: false, unstable: false };
  const positions = new Map<string, number>();
  const cursors = new Set<string>();
  const records: RecordData[] = [];
  let unstable = false;
  for (const page of pages) {
    for (const record of page.records) {
      const prior = positions.get(record.recordID);
      if (prior !== undefined) {
        unstable = true;
        if (record.revision > records[prior].revision) records[prior] = record;
        continue;
      }
      positions.set(record.recordID, records.length);
      records.push(record);
    }
    if (page.nextCursor) {
      if (cursors.has(page.nextCursor)) unstable = true;
      cursors.add(page.nextCursor);
    }
  }
  return {
    records,
    hasMore: !unstable && pages.at(-1)!.hasMore,
    unstable,
  };
}
