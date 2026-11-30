import { api } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";
import { bookingQuantityUnits } from "@/features/commands/booking-duration-model";
import { loadBookingRecords } from "@/features/commands/booking-services-loader";

const references = [
  "resourceId",
  "clientProductUnitId",
  "visitItemId",
] as const;
export function visitEditItems(rows: RecordData[]): Draft[] {
  return rows
    .filter((row) => !row.retail_item_id)
    .sort((a, b) => Number(a.line_number) - Number(b.line_number))
    .map((row) => ({
      serviceId: row.service_id,
      quantity: String(row.quantity ?? "1"),
      visitItemId: row.recordID,
      ...(row.discount_bps != null
        ? { discountBps: String(row.discount_bps) }
        : {}),
      ...(row.resource_id ? { resourceId: row.resource_id } : {}),
      ...(row.client_product_unit_id
        ? { clientProductUnitId: row.client_product_unit_id }
        : {}),
    }));
}
export function editItemsRequest(items: Draft[]) {
  return items.map((item) => ({
    serviceId: item.serviceId,
    quantity: String(item.quantity ?? "1"),
    ...(item.discountBps !== undefined && item.discountBps !== ""
      ? { discountBps: String(item.discountBps) }
      : {}),
    ...Object.fromEntries(
      references.filter((key) => item[key]).map((key) => [key, item[key]]),
    ),
  }));
}
const signature = (items: Draft[]) =>
  JSON.stringify(
    items.map((item) => [
      item.serviceId,
      bookingQuantityUnits(item.quantity)?.toString() ?? "invalid",
      item.discountBps == null || item.discountBps === ""
        ? null
        : Number(item.discountBps),
      item.resourceId || null,
      item.clientProductUnitId || null,
      item.visitItemId || null,
    ]),
  );
export function sameVisitEditItems(items: Draft[], baseline: RecordData[]) {
  return signature(items) === signature(visitEditItems(baseline));
}
export function validEditItems(value: unknown): value is Draft[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 50 &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        Object.keys(item).every((key) =>
          ["serviceId", "quantity", "discountBps", ...references].includes(key),
        ) &&
        typeof item.serviceId === "string" &&
        /^[1-9]\d*$/.test(item.serviceId) &&
        bookingQuantityUnits(item.quantity) &&
        (item.discountBps === undefined ||
          (typeof item.discountBps === "string" &&
            /^(0|[1-9]\d{0,3}|10000)$/.test(item.discountBps))) &&
        references.every(
          (key) =>
            item[key] === undefined ||
            (typeof item[key] === "string" && /^[1-9]\d*$/.test(item[key])),
        ),
    )
  );
}

export function matchesEditItems(
  rows: unknown,
  request: Record<string, unknown>,
) {
  if (!validEditItems(request.items) || !Array.isArray(rows)) return false;
  const ids = new Set<string>();
  for (const row of rows as RecordData[]) {
    if (
      !row ||
      row.module !== "visit_items" ||
      row.network_id !== request.networkId ||
      row.visit_id !== request.visitId ||
      !/^[1-9]\d*$/.test(String(row.recordID)) ||
      ids.has(row.recordID) ||
      !/^(0|[1-9]\d*)$/.test(String(row.base_unit_price_minor)) ||
      !/^(0|[1-9]\d*)$/.test(String(row.final_amount_minor)) ||
      (row.retail_item_id &&
        (row.service_id ||
          !/^[1-9]\d*$/.test(String(row.retail_item_id)) ||
          !bookingQuantityUnits(row.quantity) ||
          !Number.isSafeInteger(Number(row.line_number)) ||
          Number(row.line_number) <= 50 ||
          row.duration_minutes != null))
    )
      return false;
    ids.add(row.recordID);
  }
  const services = (rows as RecordData[]).filter((row) => !row.retail_item_id);
  return (
    services.length === request.items.length &&
    services.every((row, index) => {
      const item = (request.items as Draft[])[index];
      return (
        Number(row.line_number) === index + 1 &&
        row.service_id === item.serviceId &&
        bookingQuantityUnits(row.quantity) ===
          bookingQuantityUnits(item.quantity) &&
        (row.resource_id || null) === (item.resourceId || null) &&
        (row.client_product_unit_id || null) ===
          (item.clientProductUnitId || null) &&
        (item.discountBps === undefined ||
          (row.discount_bps != null &&
            Number(row.discount_bps) === Number(item.discountBps))) &&
        Number.isSafeInteger(Number(row.duration_minutes)) &&
        Number(row.duration_minutes) > 0
      );
    })
  );
}
export function matchesEditItemReadback(
  rows: RecordData[],
  receipt: RecordData[],
  request: Record<string, unknown>,
) {
  if (
    !matchesEditItems(rows, request) ||
    !matchesEditItems(receipt, request) ||
    rows.length !== receipt.length
  )
    return false;
  const byId = new Map(receipt.map((row) => [row.recordID, row]));
  return rows.every((row) => {
    const expected = byId.get(row.recordID);
    return (
      expected &&
      [
        "line_number",
        "service_id",
        "retail_item_id",
        "quantity",
        "base_unit_price_minor",
        "discount_bps",
        "final_amount_minor",
        "duration_minutes",
        "sale_item_id",
        "name_snapshot",
      ].every(
        (key) =>
          (row[key] == null ? null : String(row[key])) ===
          (expected[key] == null ? null : String(expected[key])),
      )
    );
  });
}

export async function loadEditVisitItems(
  networkId: string,
  visitId: string,
  read: typeof api = api,
) {
  return (
    await loadBookingRecords(
      {
        networkId,
        module: "visit_items",
        filters: { "filter.visit_id": visitId },
      },
      read,
    )
  ).sort((a, b) => Number(a.line_number) - Number(b.line_number));
}
export async function loadVisitItemEditEligibility(
  record: RecordData,
  read: typeof api = api,
) {
  const networkId = String(record.network_id),
    visitId = record.recordID;
  const readVisit = () =>
    read<RecordData>(`/v1/records/visits/${visitId}?networkId=${networkId}`);
  const before = await readVisit();
  const [items, sales, deliveries, movements] = await Promise.all([
    loadEditVisitItems(networkId, visitId, read),
    ...["sales", "service_deliveries", "money_movements"].map((module) =>
      loadBookingRecords(
        { networkId, module, filters: { "filter.visit_id": visitId } },
        read,
      ),
    ),
  ]);
  const fresh = await readVisit();
  if (
    fresh.module !== "visits" ||
    fresh.recordID !== visitId ||
    fresh.network_id !== record.network_id ||
    fresh.branch_id !== record.branch_id ||
    before.recordID !== fresh.recordID ||
    before.branch_id !== fresh.branch_id ||
    before.network_id !== fresh.network_id ||
    before.revision !== fresh.revision ||
    !Number.isSafeInteger(fresh.revision) ||
    fresh.revision < record.revision
  )
    throw new Error("Запись изменилась. Загрузите актуальную запись.");
  return {
    items,
    canEdit:
      !sales.length &&
      !deliveries.length &&
      !movements.length &&
      !items.some((item) => item.sale_item_id),
    reason: "Услуги нельзя изменить после продажи, оплаты или оказания",
  };
}
