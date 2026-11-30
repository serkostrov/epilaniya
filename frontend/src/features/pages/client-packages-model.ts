import { api, ApiError, recordPath } from "@/lib/api";
import { dateLabel } from "@/lib/format";
import type { CursorRecordPage, RecordData, Schema } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";

export type PackageContext = {
  userId: string;
  networkId: string;
  branchId: string;
  clientId: string;
  timeZone: string;
  schema: Schema;
};
export type PackageBalance = {
  label: string;
  quantity?: string;
  amountMinor?: string;
};
export type ClientPackageRow = RecordData & {
  title: string;
  number: string;
  purchaseDate: string | null;
  purchaseBranch: string;
  expiry: string | null;
  expiryPending: string;
  status: string;
  state: string;
  balances: PackageBalance[];
  balancesUnavailable: boolean;
  sourceBalance: boolean;
  sourceCapturedAt?: string | null;
  saleItemId?: string;
  saleId?: string;
};
export function sourceBalanceLabel(row: ClientPackageRow, timeZone: string) {
  if (
    !row.sourceCapturedAt ||
    !Number.isFinite(Date.parse(row.sourceCapturedAt))
  )
    return "Исходный остаток";
  const hasTime = !/^\d{4}-\d{2}-\d{2}$/.test(row.sourceCapturedAt);
  return `Остаток по источнику на ${dateLabel(row.sourceCapturedAt, timeZone, hasTime)}`;
}
export type PackageSnapshot = {
  scope: string;
  products: RecordData[];
  sources: RecordData[];
  units: RecordData[];
  canReadUnits: boolean;
  originalSales?: { saleItemId: string; saleId: string }[];
};
type Reader = <T>(path: string) => Promise<T>;

export function canReadPackagesModule(schema: Schema, handle: string) {
  return (
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle))
  );
}

export function packageScope(context: PackageContext) {
  return JSON.stringify([
    context.userId,
    context.networkId,
    context.branchId,
    context.clientId,
    context.timeZone,
    context.schema.actor,
    context.schema.permissions.readableModules,
    context.schema.modules.filter((module) =>
      [
        "client_products",
        "client_product_units",
        "source_package_snapshots",
        "sale_items",
        "sales",
      ].includes(module.handle),
    ),
  ]);
}

/** Calendar dates from the source never pass through a branch timezone. */
export function sourceCalendarDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const [, day, month, year] = match;
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
function instant(value: unknown): string | null {
  const raw = text(value);
  return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
}
function cells(source: RecordData | undefined): string[] {
  const raw = object(source?.raw_source_json).cells;
  return Array.isArray(raw) && raw.every((cell) => typeof cell === "string")
    ? raw
    : [];
}
export function displayQuantity(value: unknown): string | undefined {
  const raw = String(value ?? "");
  if (!/^\d+(?:\.\d{1,4})?$/.test(raw)) return undefined;
  const [whole, fraction = ""] = raw.split(".");
  const decimal = fraction.replace(/0+$/, "");
  return `${BigInt(whole)}${decimal ? "," + decimal : ""}`;
}

/** A comma inside a pool label does not create additional service quantities. */
function poolLabels(source: RecordData | undefined) {
  const raw = cells(source)[2] ?? "";
  return raw
    .split(/\r?\n/)
    .map((line) => /^(.*?)\s+\(x\d+\)$/.exec(line.trim())?.[1] ?? line.trim());
}
function sourcePools(source: RecordData) {
  const labels = poolLabels(source);
  if (!Array.isArray(source.balance_json))
    throw new Error("Не удалось прочитать исходные остатки абонемента.");
  const seen = new Set<string>();
  const balances = source.balance_json.map((value, index) => {
    const pool = object(value),
      key = text(pool.poolKey),
      quantity = displayQuantity(pool.opening_quantity);
    if (!key || seen.has(key) || quantity === undefined)
      throw new Error(
        "Исходные пулы абонемента изменились. Обновите карточку.",
      );
    seen.add(key);
    return { label: labels[index] || "Процедуры", quantity };
  });
  return balances.length
    ? balances
    : cells(source)[2]?.trim() === "Нет услуг"
      ? [{ label: "Процедуры", quantity: "0" }]
      : [];
}
function sourceMarker(product: RecordData) {
  const config = object(product.configuration_snapshot_json);
  return Boolean(
    product.source_snapshot_id ||
    config.origin === "yclients_opening_v1" ||
    Object.hasOwn(config, "sourceOpening"),
  );
}
const sourceStates: Record<string, string> = {
  Просрочен: "expired",
  "Баланс исчерпан": "exhausted",
  Заморожен: "frozen",
  "Активирован (Заморожен)": "frozen",
  Активирован: "active",
  Выпущен: "not_activated",
};
const stateLabels: Record<string, string> = {
  active: "Активен",
  exhausted: "Исчерпан",
  expired: "Истёк",
  cancelled: "Отменён",
  frozen: "Заморожен",
  pending_source: "Требует уточнения",
  not_activated: "Не активирован",
};

export function clientPackageRows(
  snapshot: PackageSnapshot,
  context: PackageContext,
  asOf = Date.now(),
): ClientPackageRow[] {
  if (snapshot.scope !== packageScope(context)) return [];
  const sources = new Map(
    snapshot.sources.map((source) => [source.recordID, source]),
  );
  const linked = new Set<string>();
  const units = new Map<string, RecordData[]>();
  for (const unit of snapshot.units) {
    const id = text(unit.client_product_id);
    units.set(id, [...(units.get(id) ?? []), unit]);
  }
  const makeRow = (
    source: RecordData | undefined,
    product: RecordData | undefined,
  ): ClientPackageRow => {
    const raw = cells(source),
      isSource = Boolean(source || (product && sourceMarker(product)));
    if (source) sourcePools(source);
    const saleLine = (raw[6] ?? "").split(/\r?\n/, 1)[0].trim();
    const sale = /^(\d{2}\.\d{2}\.\d{4})(?:[ \t]+(.+))?$/.exec(saleLine);
    const sourcePurchaseDate = sourceCalendarDate(sale?.[1]);
    const purchaseDate = isSource
      ? sourcePurchaseDate
      : instant(product?.issued_at);
    const rules = object(source?.rules_json);
    const expiry =
      instant(product?.expires_at) ||
      (rules.rulesVerified === true ? instant(rules.expiresAt) : null) ||
      sourceCalendarDate(raw[4]);
    const expiryPending = expiry
      ? ""
      : isSource
        ? rules.rulesVerified === true && rules.expiryMode === "first_use"
          ? "С момента активации"
          : `Срок уточняется${raw[4]?.trim() ? " · " + raw[4].trim() : ""}`
        : "";
    const sourceState = sourceStates[text(source?.status)];
    const notActivated =
      product?.state === "active" &&
      sourceState === "not_activated" &&
      !product.expires_at &&
      !object(product.configuration_snapshot_json).sourceActivation;
    let state = notActivated
      ? "not_activated"
      : product
        ? text(product.state)
        : sourceState || "pending_source";
    const expiryInstant = expiry
      ? Date.parse(
          /^\d{4}-\d{2}-\d{2}$/.test(expiry)
            ? `${expiry}T20:59:59.999Z`
            : expiry,
        )
      : NaN;
    if (
      ["active", "not_activated"].includes(state) &&
      Number.isFinite(expiryInstant) &&
      asOf > expiryInstant
    )
      state = "expired";
    const status = stateLabels[state] || text(source?.status) || "—";
    let balances: PackageBalance[] = [];
    if (product && snapshot.canReadUnits) {
      const labels = poolLabels(source),
        seen = new Set<string>();
      const pools = Array.isArray(source?.balance_json)
        ? source.balance_json.map(object)
        : [];
      const expected = source
        ? new Set(pools.map((pool) => text(pool.poolKey)))
        : null;
      balances = (units.get(product.recordID) ?? []).map((unit) => {
        if (isSource) {
          const key = text(unit.source_pool_key);
          if (
            !key ||
            seen.has(key) ||
            unit.unit_kind !== "procedure" ||
            (expected && !expected.has(key))
          )
            throw new Error(
              "Рабочие пулы абонемента изменились. Обновите карточку.",
            );
          seen.add(key);
        }
        const index = pools.findIndex(
          (pool) => pool.poolKey === unit.source_pool_key,
        );
        const label = isSource
          ? labels[index] || "Процедуры"
          : unit.unit_kind === "money"
            ? "Номинал"
            : "Процедуры";
        if (unit.unit_kind === "money" && !isSource) {
          const minor = text(unit.remaining_minor);
          if (!/^\d+$/.test(minor))
            throw new Error("Не удалось прочитать остаток сертификата.");
          return { label, amountMinor: minor };
        }
        const quantity = displayQuantity(unit.remaining_quantity);
        if (quantity === undefined)
          throw new Error("Не удалось прочитать рабочий остаток абонемента.");
        return { label, quantity };
      });
      if (expected && expected.size !== seen.size)
        throw new Error(
          "Не удалось полностью прочитать рабочие остатки абонемента. Обновите карточку.",
        );
    } else if (!product && source) balances = sourcePools(source);
    return {
      recordID: source
        ? `source:${source.recordID}`
        : `product:${product!.recordID}`,
      module: "client-package-view",
      revision: Math.max(source?.revision ?? 0, product?.revision ?? 0),
      title: text(source?.title) || text(product?.name_snapshot) || "Абонемент",
      number: text(source?.number) || text(product?.code) || "—",
      purchaseDate,
      purchaseBranch: isSource && sourcePurchaseDate ? text(sale?.[2]) : "",
      expiry,
      expiryPending,
      status,
      state,
      balances,
      balancesUnavailable: Boolean(product && !snapshot.canReadUnits),
      sourceBalance: !product && Boolean(source),
      sourceCapturedAt: !product && source ? instant(source.captured_at) : null,
      sale_item_id: text(product?.sale_item_id) || undefined,
      saleItemId: text(product?.sale_item_id) || undefined,
      saleId: snapshot.originalSales?.find(
        (link) => link.saleItemId === product?.sale_item_id,
      )?.saleId,
    };
  };
  const rows = snapshot.products.map((product) => {
    const id = text(product.source_snapshot_id),
      source = sources.get(id);
    if (id) {
      if (linked.has(id))
        throw new Error(
          "Абонемент связан с несколькими продуктами. Обновите карточку.",
        );
      linked.add(id);
      if (
        canReadPackagesModule(context.schema, "source_package_snapshots") &&
        !source
      )
        throw new Error(
          "Не удалось прочитать исходный абонемент продукта. Обновите карточку.",
        );
    }
    return makeRow(source, product);
  });
  for (const source of snapshot.sources)
    if (!linked.has(source.recordID)) rows.push(makeRow(source, undefined));
  return rows.sort(
    (a, b) =>
      (b.purchaseDate ?? "").localeCompare(a.purchaseDate ?? "") ||
      a.recordID.localeCompare(b.recordID),
  );
}

async function relatedRecords(
  module: string,
  context: PackageContext,
  relation: string,
  owner: string,
  read: Reader,
) {
  const records: RecordData[] = [],
    ids = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await read<CursorRecordPage>(
        recordPath(module, context.networkId, {
          [`filter.${relation}`]: owner,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const row of page.records) {
      if (
        row.module !== module ||
        row.network_id !== context.networkId ||
        row[relation] !== owner ||
        ids.has(row.recordID)
      )
        throw new Error(
          "Список абонементов изменился во время загрузки. Обновите карточку.",
        );
      ids.add(row.recordID);
      records.push(row);
    }
    if (records.length > 5000)
      throw new Error("Слишком много абонементов для карточки клиента.");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("Не удалось полностью прочитать историю абонементов.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function loadClientPackages(
  context: PackageContext,
  read: Reader = api,
): Promise<PackageSnapshot> {
  const productsAllowed = canReadPackagesModule(
    context.schema,
    "client_products",
  );
  const sourceAllowed = canReadPackagesModule(
    context.schema,
    "source_package_snapshots",
  );
  const canReadUnits =
    productsAllowed &&
    canReadPackagesModule(context.schema, "client_product_units");
  const [products, sources] = await Promise.all([
    productsAllowed
      ? relatedRecords(
          "client_products",
          context,
          "client_id",
          context.clientId,
          read,
        )
      : [],
    sourceAllowed
      ? relatedRecords(
          "source_package_snapshots",
          context,
          "client_id",
          context.clientId,
          read,
        )
      : [],
  ]);
  const snapshot: PackageSnapshot = {
    scope: packageScope(context),
    products,
    sources,
    units: [],
    canReadUnits,
  };
  // Bound concurrent parent-filtered reads; never query the global units list.
  if (canReadUnits) {
    for (let start = 0; start < products.length; start += 8) {
      snapshot.units.push(
        ...(
          await Promise.all(
            products
              .slice(start, start + 8)
              .map((product) =>
                relatedRecords(
                  "client_product_units",
                  context,
                  "client_product_id",
                  product.recordID,
                  read,
                ),
              ),
          )
        ).flat(),
      );
    }
  }
  if (
    canReadPackagesModule(context.schema, "sale_items") &&
    canReadPackagesModule(context.schema, "sales")
  ) {
    const itemIds = [
      ...new Set(
        products.map((product) => text(product.sale_item_id)).filter(Boolean),
      ),
    ];
    snapshot.originalSales = [];
    for (let start = 0; start < itemIds.length; start += 8) {
      const links = await Promise.all(
        itemIds
          .slice(start, start + 8)
          .map((saleItemId) => resolvePackageSale(saleItemId, context, read)),
      );
      snapshot.originalSales.push(
        ...links.filter(
          (link): link is { saleItemId: string; saleId: string } =>
            link !== null,
        ),
      );
    }
  }
  clientPackageRows(snapshot, context); // Validate derived pools before publishing any rows.
  return snapshot;
}

/** Resolve only a retained product link through the authorized public records API. */
export async function resolvePackageSale(
  saleItemId: string,
  context: PackageContext,
  read: Reader = api,
): Promise<{ saleItemId: string; saleId: string } | null> {
  if (!/^[1-9]\d{0,18}$/.test(saleItemId) || !context.branchId) return null;
  try {
    const item = await read<RecordData>(
      `/v1/records/sale_items/${saleItemId}?networkId=${context.networkId}`,
    );
    if (
      item.module !== "sale_items" ||
      item.recordID !== saleItemId ||
      item.network_id !== context.networkId ||
      typeof item.sale_id !== "string" ||
      !/^[1-9]\d{0,18}$/.test(item.sale_id)
    )
      return null;
    const sale = await read<RecordData>(
      `/v1/records/sales/${item.sale_id}?networkId=${context.networkId}`,
    );
    if (
      sale.module !== "sales" ||
      sale.recordID !== item.sale_id ||
      sale.network_id !== context.networkId ||
      sale.client_id !== context.clientId ||
      sale.branch_id !== context.branchId
    )
      return null;
    return { saleItemId, saleId: sale.recordID };
  } catch (error) {
    if (error instanceof ApiError && [403, 404].includes(error.status))
      return null;
    throw error;
  }
}
