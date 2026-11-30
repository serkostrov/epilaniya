import { api, recordPath } from "@/lib/api";
import { money } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";

export type EligibleUnit = { unitId: string; title: string; detail: string };
export type UnitContext = {
  networkId: string;
  clientId: string;
  branchId: string;
  serviceId: string;
  startMs: number;
  canReadSources: boolean;
};
export type UnitReader = <T>(path: string) => Promise<T>;
type Reader = UnitReader;
export type PackageUnit = EligibleUnit & {
  productId: string;
  remainingQuantity: string;
  services: { serviceId: string; title: string }[];
};
export type PackageContext = Omit<UnitContext, "serviceId">;
function stable(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
const ids = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every(id) &&
  new Set(value).size === value.length;
const sameIds = (a: unknown, b: unknown) =>
  ids(a) && ids(b) && a.length === b.length && a.every((id) => b.includes(id));
const instant = (value: unknown) =>
  typeof value === "string" ? Date.parse(value) : NaN;
function provedFirstUseDuration(
  sourceRules: Record<string, unknown>,
  rules: Record<string, unknown>,
) {
  const sourceDuration = object(sourceRules.sourceDuration);
  const duration = object(rules.sourceDuration);
  if (!sourceDuration.kind && duration.kind) return false;
  if (sourceDuration.kind === "custom_months") {
    return (
      duration.kind === sourceDuration.kind &&
      typeof sourceDuration.value === "string" &&
      /^[1-9]\d?$/.test(sourceDuration.value) &&
      duration.value === sourceDuration.value &&
      Array.isArray(sourceDuration.observedUnitTokens) &&
      sourceDuration.observedUnitTokens[0] === "мес." &&
      JSON.stringify(duration.observedUnitTokens) ===
        JSON.stringify(sourceDuration.observedUnitTokens) &&
      sourceRules.validityDays == null &&
      rules.validityDays == null
    );
  }
  if (sourceDuration.kind && sourceDuration.kind !== "custom_days")
    return false;
  if (
    sourceDuration.kind === "custom_days" &&
    (duration.kind !== "custom_days" ||
      duration.value !== sourceDuration.value ||
      String(sourceRules.validityDays) !== sourceDuration.value ||
      !Array.isArray(sourceDuration.observedUnitTokens) ||
      sourceDuration.observedUnitTokens[0] !== "д." ||
      JSON.stringify(duration.observedUnitTokens) !==
        JSON.stringify(sourceDuration.observedUnitTokens))
  )
    return false;
  return (
    Number.isSafeInteger(sourceRules.validityDays) &&
    Number(sourceRules.validityDays) > 0 &&
    Number(sourceRules.validityDays) <= 36500 &&
    rules.validityDays === sourceRules.validityDays
  );
}
function branchPoolAllows(
  pool: Record<string, unknown>,
  sourceRules: Record<string, unknown>,
  context: UnitContext,
) {
  const categoryScope =
    Array.isArray(sourceRules.categorySelections) &&
    sourceRules.categorySelections.length > 0;
  if (pool.allowed_service_ids_by_branch === undefined) return !categoryScope;
  const map = object(pool.allowed_service_ids_by_branch);
  const allowedServices = pool.allowed_service_ids;
  if (
    !sameIds(Object.keys(map), sourceRules.allowedBranchIds) ||
    !ids(allowedServices)
  )
    return false;
  const union = new Set<string>();
  for (const services of Object.values(map)) {
    if (
      !ids(services) ||
      !services.length ||
      services.some((service) => !allowedServices.includes(service))
    )
      return false;
    services.forEach((service) => union.add(service));
  }
  const branchServices = map[context.branchId];
  return (
    sameIds([...union], allowedServices) &&
    ids(branchServices) &&
    branchServices.includes(context.serviceId)
  );
}
function quantity(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^\d+(?:\.\d{1,4})?$/.test(value))
    return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
}
export function sourceUnitMarker(product: RecordData) {
  const config = object(product.configuration_snapshot_json);
  return (
    product.source_snapshot_id != null ||
    config.origin === "yclients_opening_v1" ||
    Object.hasOwn(config, "sourceOpening")
  );
}
function available(product: RecordData, context: UnitContext, nowMs: number) {
  const branches = product.allowed_branch_ids;
  return (
    product.network_id === context.networkId &&
    product.client_id === context.clientId &&
    product.state === "active" &&
    (branches === undefined ||
      (ids(branches) &&
        (!branches.length || branches.includes(context.branchId)))) &&
    Number.isFinite(instant(product.issued_at)) &&
    instant(product.issued_at) <= context.startMs &&
    (!product.expires_at ||
      (Number.isFinite(instant(product.expires_at)) &&
        instant(product.expires_at) > Math.max(nowMs, context.startMs)))
  );
}

/** Display eligibility only. The domain verifies the full import proof and rights at consumption. */
export function eligibleClientUnit(
  product: RecordData,
  unit: RecordData,
  source: RecordData | undefined,
  context: UnitContext,
  nowMs: number,
): EligibleUnit | null {
  if (
    !available(product, context, nowMs) ||
    unit.network_id !== context.networkId ||
    unit.client_product_id !== product.recordID
  )
    return null;
  const opening = sourceUnitMarker(product);
  if (opening) {
    const config = object(product.configuration_snapshot_json),
      marker = object(config.sourceOpening),
      rules = object(config.rules),
      sourceRules = object(source?.rules_json);
    if (
      !context.canReadSources ||
      config.origin !== "yclients_opening_v1" ||
      marker.financialBasis !== "unresolved" ||
      product.sale_item_id != null ||
      !source ||
      source.module !== "source_package_snapshots" ||
      ![
        product.source_snapshot_id,
        product.network_id,
        product.client_id,
        product.branch_id,
        product.operation_id,
        source.import_run_id,
      ].every(id) ||
      source.recordID !== product.source_snapshot_id ||
      source.network_id !== context.networkId ||
      source.client_id !== context.clientId ||
      source.branch_id !== product.branch_id ||
      source.link_status !== "matched" ||
      source.source_system !== "yclients" ||
      source.source_tenant !== "624783" ||
      typeof source.source_instance_id !== "string" ||
      !source.source_instance_id ||
      source.source_key !==
        `yclients:624783:package:${source.source_instance_id}` ||
      source.source_key !== marker.sourceKey ||
      source.source_file_sha256 !==
        "ce51472ca35ab36644425cc2ce4e1317b1c728e7f39c9875c671d87747ca18b6" ||
      source.operation_id !== product.operation_id ||
      !Number.isFinite(instant(marker.asOf)) ||
      instant(marker.asOf) !== instant(source.captured_at) ||
      instant(marker.asOf) !== instant(product.issued_at) ||
      rules.rulesVerified !== true ||
      sourceRules.rulesVerified !== true ||
      stable(rules.categorySelections) !==
        stable(sourceRules.categorySelections) ||
      !sameIds(rules.allowedBranchIds, sourceRules.allowedBranchIds) ||
      !sameIds(rules.allowedBranchIds, product.allowed_branch_ids) ||
      !ids(rules.allowedBranchIds) ||
      !rules.allowedBranchIds.includes(context.branchId)
    )
      return null;
    if (
      !product.expires_at &&
      !(
        sourceRules.expiryMode === "first_use" &&
        rules.expiryMode === "first_use" &&
        source.status === "Выпущен" &&
        provedFirstUseDuration(sourceRules, rules)
      )
    )
      return null;
    if (
      !Array.isArray(source.balance_json) ||
      !unit.source_pool_key ||
      unit.unit_kind !== "procedure" ||
      unit.remaining_minor != null ||
      unit.issued_minor != null ||
      unit.allocated_revenue_minor != null
    )
      return null;
    const pools = source.balance_json.map(object);
    if (
      pools.some(
        (pool) =>
          typeof pool.poolKey !== "string" ||
          !pool.poolKey ||
          !ids(pool.allowed_service_ids) ||
          !pool.allowed_service_ids.length,
      ) ||
      new Set(pools.map((pool) => pool.poolKey)).size !== pools.length
    )
      return null;
    const pool = pools.find((pool) => pool.poolKey === unit.source_pool_key);
    if (
      !pool ||
      !ids(pool.allowed_service_ids) ||
      !pool.allowed_service_ids.includes(context.serviceId) ||
      !branchPoolAllows(pool, sourceRules, context) ||
      (unit.service_id != null &&
        !pool.allowed_service_ids.includes(String(unit.service_id))) ||
      (unit.allowed_service_ids !== undefined &&
        !sameIds(unit.allowed_service_ids, pool.allowed_service_ids))
    )
      return null;
    const issued = quantity(unit.issued_quantity),
      initial = quantity(pool.opening_quantity),
      remaining = quantity(unit.remaining_quantity);
    if (
      issued === null ||
      initial !== issued ||
      remaining === null ||
      remaining > issued
    )
      return null;
  }
  const title = String(product.name_snapshot || product.code || "Продукт");
  if (
    unit.unit_kind === "procedure" &&
    (opening || unit.service_id === context.serviceId) &&
    (quantity(unit.remaining_quantity) ?? 0n) > 0n
  ) {
    const remaining = String(unit.remaining_quantity)
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "")
      .replace(".", ",");
    return {
      unitId: unit.recordID,
      title,
      detail: `Осталось ${remaining} процедур`,
    };
  }
  if (
    !opening &&
    unit.unit_kind === "money" &&
    typeof unit.remaining_minor === "string" &&
    /^\d+$/.test(unit.remaining_minor) &&
    BigInt(unit.remaining_minor) > 0n
  )
    return {
      unitId: unit.recordID,
      title,
      detail: `Номинал ${money(unit.remaining_minor)}`,
    };
  return null;
}

async function related(
  module: string,
  relation: string,
  parentId: string,
  context: UnitContext,
  read: Reader,
) {
  const records: RecordData[] = [],
    seen = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await read<CursorRecordPage>(
        recordPath(module, context.networkId, {
          [`filter.${relation}`]: parentId,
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
        row[relation] !== parentId ||
        seen.has(row.recordID)
      )
        throw new Error("Список остатков изменился во время загрузки");
      records.push(row);
      seen.add(row.recordID);
    }
    if (records.length > 5000)
      throw new Error("Слишком много остатков. Уточните данные клиента");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("Не удалось полностью прочитать остатки");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function loadEligibleUnits(
  context: UnitContext,
  read: Reader = api,
  nowMs = Date.now(),
): Promise<EligibleUnit[]> {
  const products = (
    await related(
      "client_products",
      "client_id",
      context.clientId,
      context,
      read,
    )
  ).filter((product) => available(product, context, nowMs));
  const result: EligibleUnit[] = [];
  for (let start = 0; start < products.length; start += 6) {
    const batch = await Promise.all(
      products.slice(start, start + 6).map(async (product) => {
        if (sourceUnitMarker(product) && !context.canReadSources) return [];
        const [units, source] = await Promise.all([
          related(
            "client_product_units",
            "client_product_id",
            product.recordID,
            context,
            read,
          ),
          sourceUnitMarker(product) &&
          typeof product.source_snapshot_id === "string" &&
          /^[1-9]\d*$/.test(product.source_snapshot_id)
            ? read<RecordData>(
                `/v1/records/source_package_snapshots/${product.source_snapshot_id}?networkId=${encodeURIComponent(context.networkId)}`,
              )
            : undefined,
        ]);
        return units.flatMap((unit) => {
          const option = eligibleClientUnit(
            product,
            unit,
            source,
            context,
            nowMs,
          );
          return option ? [option] : [];
        });
      }),
    );
    result.push(...batch.flat());
  }
  return result;
}

export function currentUnitOptions(
  data: { scope: string; units: EligibleUnit[] } | undefined,
  scope: string,
) {
  return data?.scope === scope ? data.units : undefined;
}

/** Product-first selection uses the same proof as the booking picker for every offered service. */
export async function loadPackageUnits(
  context: PackageContext,
  read: UnitReader = api,
  nowMs = Date.now(),
): Promise<PackageUnit[]> {
  const unitContext: UnitContext = { ...context, serviceId: "" };
  const products = (
    await related(
      "client_products",
      "client_id",
      context.clientId,
      unitContext,
      read,
    )
  ).filter((product) => available(product, unitContext, nowMs));
  const serviceCache = new Map<string, Promise<RecordData>>();
  const service = (serviceId: string) => {
    let pending = serviceCache.get(serviceId);
    if (!pending) {
      pending = read<RecordData>(
        `/v1/records/services/${serviceId}?networkId=${encodeURIComponent(context.networkId)}`,
      );
      serviceCache.set(serviceId, pending);
    }
    return pending;
  };
  const result: PackageUnit[] = [];
  for (let start = 0; start < products.length; start += 6) {
    const batch = await Promise.all(
      products.slice(start, start + 6).map(async (product) => {
        const opening = sourceUnitMarker(product);
        if (opening && !context.canReadSources) return [];
        const [units, source] = await Promise.all([
          related(
            "client_product_units",
            "client_product_id",
            product.recordID,
            unitContext,
            read,
          ),
          opening && id(product.source_snapshot_id)
            ? read<RecordData>(
                `/v1/records/source_package_snapshots/${product.source_snapshot_id}?networkId=${encodeURIComponent(context.networkId)}`,
              )
            : undefined,
        ]);
        const options: PackageUnit[] = [];
        for (const unit of units) {
          if (unit.unit_kind !== "procedure") continue;
          const pool = Array.isArray(source?.balance_json)
            ? source.balance_json
                .map(object)
                .find((item) => item.poolKey === unit.source_pool_key)
            : undefined;
          const candidateIds = opening
            ? pool?.allowed_service_ids
            : unit.service_id
              ? [unit.service_id]
              : [];
          if (!ids(candidateIds) || !candidateIds.length) continue;
          const proved = candidateIds.flatMap((serviceId) => {
            const choice = eligibleClientUnit(
              product,
              unit,
              source,
              { ...context, serviceId },
              nowMs,
            );
            return choice ? [{ choice, serviceId }] : [];
          });
          const services = await Promise.all(
            proved.map(async ({ serviceId }) => {
              const row = await service(serviceId);
              if (
                row.recordID !== serviceId ||
                row.module !== "services" ||
                row.network_id !== context.networkId
              )
                throw new Error("Не удалось проверить состав абонемента");
              return row.active === true &&
                typeof row.name === "string" &&
                row.name.trim()
                ? { serviceId, title: row.name }
                : null;
            }),
          );
          const availableServices = services.filter(
            (row): row is { serviceId: string; title: string } => row !== null,
          );
          if (!availableServices.length) continue;
          const choice = proved[0].choice;
          options.push({
            ...choice,
            productId: product.recordID,
            remainingQuantity: String(unit.remaining_quantity),
            title: product.code
              ? `${choice.title} · № ${product.code}`
              : choice.title,
            services: availableServices,
          });
        }
        return options;
      }),
    );
    result.push(...batch.flat());
  }
  return result;
}

export function currentPackageOptions(
  data: { scope: string; units: PackageUnit[] } | undefined,
  scope: string,
) {
  return data?.scope === scope ? data.units : undefined;
}

export function packageSelectionPatch(
  unit: PackageUnit | undefined,
  currentServiceId: string,
) {
  const serviceId =
    unit?.services.find((service) => service.serviceId === currentServiceId)
      ?.serviceId ??
    (unit?.services.length === 1 ? unit.services[0].serviceId : "");
  return {
    clientProductUnitId: unit?.unitId ?? "",
    serviceId,
    packageReady: Boolean(serviceId),
    ...(serviceId === currentServiceId
      ? {}
      : {
          price: "",
          manual: false,
          resourceId: undefined,
          visitItemId: undefined,
        }),
  };
}
