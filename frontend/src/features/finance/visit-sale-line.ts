import type { RecordData } from "@/lib/types";

export function visitSaleLine(item: RecordData) {
  return {
    ...(item.retail_item_id
      ? { kind: "retail", retailItemId: item.retail_item_id }
      : { kind: "service", serviceId: item.service_id }),
    ...(item.quantity != null ? { quantity: item.quantity } : {}),
    ...(item.discount_bps != null ? { discountBps: item.discount_bps } : {}),
    visitItemId: item.recordID,
  };
}
