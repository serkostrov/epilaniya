import { api, recordPath } from "@/lib/api";
import type {
  ActionOutcome,
  CursorRecordPage,
  RecordData,
  RecordPage,
} from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { referenceIds } from "@/features/records/reference-options";

export type CategoryContext = {
  userId: string;
  networkId: string;
  clientId: string;
  branchId: string;
};
export type CategorySnapshot = {
  client: RecordData;
  links: RecordData[];
  categories: RecordData[];
};
export const categoryScope = (context: CategoryContext) => ({
  userId: context.userId,
  networkId: context.networkId,
  // This command belongs to a client across the network, including both card surfaces.
  code: `WF-01:categories:${context.clientId}`,
});
const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[1-9]\d{0,18}$/.test(id) &&
  BigInt(id) <= 9223372036854775807n;
const revision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
function validRecord(
  record: unknown,
  module: string,
  networkId: string,
): record is RecordData {
  if (!record || typeof record !== "object") return false;
  const value = record as RecordData;
  return (
    value.module === module &&
    value.network_id === networkId &&
    validId(value.recordID) &&
    revision(value.revision)
  );
}
export function validCategoryRequest(
  request: Record<string, unknown>,
  context: CategoryContext,
) {
  const common = [
    "networkId",
    "clientId",
    "expectedRevision",
    "mode",
    "reason",
  ];
  return (
    request.networkId === context.networkId &&
    request.clientId === context.clientId &&
    validId(request.networkId) &&
    validId(request.clientId) &&
    revision(request.expectedRevision) &&
    (request.reason === undefined ||
      (typeof request.reason === "string" && Boolean(request.reason.trim()))) &&
    (request.mode === "category_add"
      ? validId(request.categoryId) &&
        Object.keys(request).every((key) =>
          [...common, "categoryId"].includes(key),
        )
      : request.mode === "category_revoke" &&
        validId(request.linkId) &&
        revision(request.expectedLinkRevision) &&
        Object.keys(request).every((key) =>
          [...common, "linkId", "expectedLinkRevision"].includes(key),
        ))
  );
}
export function confirmedCategoryResult(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
) {
  const { client, link, changed } = outcome.result ?? {};
  const networkId = String(request.networkId);
  if (
    !outcome.ok ||
    outcome.error ||
    (outcome.workflow && outcome.workflow !== "WF-01") ||
    typeof changed !== "boolean" ||
    !validRecord(client, "clients", networkId) ||
    client.recordID !== request.clientId ||
    client.revision < Number(request.expectedRevision) + Number(changed) ||
    !validRecord(link, "client_category_links", networkId) ||
    link.client_id !== request.clientId ||
    !["manual", "import"].includes(String(link.origin)) ||
    Boolean(link.rule_id) ||
    !validId(link.category_id)
  )
    return null;
  if (
    request.mode === "category_add"
      ? link.origin !== "manual" ||
        link.category_id !== request.categoryId ||
        Boolean(link.revoked_at)
      : link.recordID !== request.linkId ||
        !link.revoked_at ||
        link.revision < Number(request.expectedLinkRevision) + Number(changed)
  )
    return null;
  return { client, link, changed };
}

/** Keep independent active grounds; revoking one link never removes its other grounds. */
export function activeClientCategories(
  snapshot: Pick<CategorySnapshot, "links" | "categories">,
) {
  const categories = new Map(
    snapshot.categories.map((category) => [category.recordID, category]),
  );
  const groups = new Map<
    string,
    {
      category: RecordData;
      manualLinks: RecordData[];
      manageableLinks: RecordData[];
    }
  >();
  for (const link of snapshot.links) {
    if (link.revoked_at) continue;
    const id = String(link.category_id),
      category = categories.get(id);
    if (!category) continue;
    let group = groups.get(id);
    if (!group) {
      group = { category, manualLinks: [], manageableLinks: [] };
      groups.set(id, group);
    }
    if (link.origin === "manual") group.manualLinks.push(link);
    if (["manual", "import"].includes(String(link.origin)) && !link.rule_id)
      group.manageableLinks.push(link);
  }
  return [...groups.values()];
}

type Read = <T>(path: string) => Promise<T>;
/** All links, including revoked ones, with no partial snapshot after a failed cursor page. */
export async function loadCategorySnapshot(
  context: CategoryContext,
  read: Read = api,
): Promise<CategorySnapshot> {
  if (
    !context.userId ||
    !validId(context.networkId) ||
    !validId(context.clientId)
  )
    throw new Error("Некорректная карточка клиента");
  const readClient = async () => {
    const client = await read<RecordData>(
      `/v1/records/clients/${context.clientId}?networkId=${context.networkId}`,
    );
    if (
      !validRecord(client, "clients", context.networkId) ||
      client.recordID !== context.clientId
    )
      throw new Error("Сервер вернул другую карточку клиента");
    return client;
  };
  const scan = async () => {
    const links: RecordData[] = [],
      ids = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined,
      pages = 0;
    do {
      const page = validateCursorRecordPage(
        await read<CursorRecordPage>(
          recordPath("client_category_links", context.networkId, {
            "filter.client_id": context.clientId,
            pagination: "cursor",
            sort: "recordID",
            direction: "asc",
            limit: 500,
            cursor,
          }),
        ),
        500,
      );
      pages++;
      for (const link of page.records) {
        if (
          !validRecord(link, "client_category_links", context.networkId) ||
          link.client_id !== context.clientId ||
          !validId(link.category_id) ||
          ids.has(link.recordID)
        )
          throw new Error("Состав категорий изменился. Обновите данные.");
        ids.add(link.recordID);
        links.push(link);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor))
        throw new Error("Страница категорий повторилась. Обновите данные.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { links, pages };
  };
  let previous: RecordData[] | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await readClient(),
      { links, pages } = await scan();
    const client = await readClient();
    const stable =
      pages === 1 ||
      (previous?.length === links.length &&
        links.every(
          (link, i) =>
            link.recordID === previous![i].recordID &&
            link.revision === previous![i].revision,
        ));
    previous = links;
    if (before.revision !== client.revision || !stable) continue;
    const ids = referenceIds(
      links
        .filter((link) => !link.revoked_at)
        .map((link) => String(link.category_id)),
    );
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 100)
      chunks.push(ids.slice(i, i + 100));
    const categories = (
      await Promise.all(
        chunks.map(async (chunk) => {
          const page = await read<RecordPage>(
            recordPath("client_categories", context.networkId, {
              ids: chunk.join(","),
              limit: 100,
              sort: "recordID",
              direction: "asc",
            }),
          );
          if (
            !Array.isArray(page.records) ||
            page.total !== chunk.length ||
            page.records.length !== chunk.length ||
            new Set(page.records.map((row) => row.recordID)).size !==
              chunk.length ||
            page.records.some(
              (row) =>
                !validRecord(row, "client_categories", context.networkId) ||
                !chunk.includes(row.recordID),
            )
          )
            throw new Error("Не удалось загрузить все категории клиента");
          return page.records;
        }),
      )
    ).flat();
    return { client, links, categories };
  }
  throw new Error("Категории меняются во время загрузки. Обновите данные.");
}
