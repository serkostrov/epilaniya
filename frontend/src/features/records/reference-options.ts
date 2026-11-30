import { api, recordPath } from "@/lib/api";
import type { RecordPage } from "@/lib/types";

export function referenceIds(ids: readonly string[]) {
  if (
    ids.some(
      (id) => !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n,
    )
  )
    throw new Error("Некорректный список доступных записей");
  return [...new Set(ids)].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );
}

/** Each chunk searches on the server; no partial result is exposed. */
export async function restrictedReferenceOptions(
  module: string,
  networkId: string,
  ids: readonly string[],
  query: string,
  filters: Record<string, string>,
  read: (path: string) => Promise<RecordPage> = api,
): Promise<RecordPage> {
  const allowed = referenceIds(ids);
  const chunks: string[][] = [];
  for (let index = 0; index < allowed.length; index += 100)
    chunks.push(allowed.slice(index, index + 100));
  const pages = await Promise.all(
    chunks.map(async (chunk) => {
      const page = await read(
        recordPath(module, networkId, {
          ...filters,
          ids: chunk.join(","),
          q: query,
          limit: 40,
          sort: "recordID",
          direction: "asc",
        }),
      );
      if (
        !Array.isArray(page.records) ||
        !Number.isSafeInteger(page.total) ||
        page.total < page.records.length ||
        page.records.some((record) => !chunk.includes(record.recordID))
      )
        throw new Error("Не удалось проверить список доступных записей");
      return page;
    }),
  );
  const records = pages
    .flatMap((page) => page.records)
    .sort((a, b) =>
      BigInt(a.recordID) < BigInt(b.recordID)
        ? -1
        : BigInt(a.recordID) > BigInt(b.recordID)
          ? 1
          : 0,
    );
  return {
    records: records.slice(0, 40),
    total: pages.reduce((sum, page) => sum + page.total, 0),
    offset: 0,
    limit: 40,
  };
}
