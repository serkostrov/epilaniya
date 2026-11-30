import { ApiError } from "../../lib/api";

/** One authenticated, branch-scoped polling lifetime. No module-global state. */
export type VisitWatchScope = {
  userId: string;
  networkId: string;
  branchId: string;
};

export type VisitWatchRecord = {
  recordID: string;
  createdAt: string;
  networkId: string;
  branchId: string;
};

export type VisitWatchQuery = {
  fromCreatedAt?: string;
  direction: "asc" | "desc";
  limit: number;
  cursor?: string;
};

export type VisitWatchPage = {
  records: VisitWatchRecord[];
  hasMore: boolean;
  nextCursor: string | null;
};

type ReadPage = (
  scope: VisitWatchScope,
  query: VisitWatchQuery,
  signal: AbortSignal,
) => Promise<VisitWatchPage>;

const PAGE_SIZE = 500;

function isTransientReadError(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.status === 0 ||
      error.status === 408 ||
      error.status === 429 ||
      (error.status >= 500 && error.status < 600))
  );
}

function assertRecord(record: VisitWatchRecord, scope: VisitWatchScope) {
  if (
    record.networkId !== scope.networkId ||
    record.branchId !== scope.branchId ||
    !/^\d+$/.test(record.recordID) ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    throw new Error("Visit watcher received a record outside its scope");
  }
}

function compareRecords(a: VisitWatchRecord, b: VisitWatchRecord) {
  const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (time) return time;
  const first = BigInt(a.recordID);
  const second = BigInt(b.recordID);
  return first > second ? 1 : first < second ? -1 : 0;
}

function assertPage(
  page: VisitWatchPage,
  scope: VisitWatchScope,
  limit: number,
) {
  if (
    !Array.isArray(page.records) ||
    page.records.length > limit ||
    typeof page.hasMore !== "boolean" ||
    (page.hasMore &&
      (page.records.length === 0 ||
        typeof page.nextCursor !== "string" ||
        page.nextCursor.length === 0)) ||
    (!page.hasMore && page.nextCursor !== null)
  ) {
    throw new Error("Visit watcher received an invalid page");
  }
  page.records.forEach((record) => assertRecord(record, scope));
}

export function createVisitWatch({
  scope,
  read,
  onNew,
}: {
  scope: VisitWatchScope;
  read: ReadPage;
  onNew: (count: number) => void;
}) {
  const controller = new AbortController();
  let active = true;
  let inFlight = false;
  let initialized = false;
  let watermark: VisitWatchRecord | null = null;

  async function check() {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      if (!initialized) {
        // An existing visit is only a baseline, never a notification.
        const page = await read(
          scope,
          { direction: "desc", limit: 1 },
          controller.signal,
        );
        if (!active) return;
        assertPage(page, scope, 1);
        watermark = page.records[0] ?? null;
        initialized = true;
        return;
      }

      const previous = watermark;
      let newest = previous;
      let count = 0;
      let cursor: string | undefined;
      const seen = new Set<string>();
      const seenCursors = new Set<string>();
      while (active) {
        const page = await read(
          scope,
          {
            fromCreatedAt: previous?.createdAt,
            direction: "asc",
            limit: PAGE_SIZE,
            cursor,
          },
          controller.signal,
        );
        if (!active) return;
        assertPage(page, scope, PAGE_SIZE);
        for (const record of page.records) {
          if (seen.has(record.recordID)) continue;
          seen.add(record.recordID);
          if (!previous || compareRecords(record, previous) > 0) {
            count += 1;
            if (!newest || compareRecords(record, newest) > 0) newest = record;
          }
        }
        if (!page.hasMore) break;
        const nextCursor = page.nextCursor!;
        if (seenCursors.has(nextCursor))
          throw new Error("Visit watcher cursor did not advance");
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      if (!active) return;
      watermark = newest;
      if (count > 0) onNew(count);
    } catch (error) {
      if (
        active &&
        !controller.signal.aborted &&
        !isTransientReadError(error)
      ) {
        // Lost access or an invalid response must not carry history into a new
        // baseline. Transient read failures retain the last completed watermark;
        // the next poll restarts all pages, so partial counts never commit.
        initialized = false;
        watermark = null;
      }
    } finally {
      inFlight = false;
    }
  }

  return {
    check,
    stop() {
      active = false;
      controller.abort();
    },
  };
}
