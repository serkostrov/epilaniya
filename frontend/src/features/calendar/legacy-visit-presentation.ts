import type { RecordData } from "@/lib/types";
import { effectiveLegacyValues } from "./legacy-visit-correction";
import { visitReferenceId } from "./calendar-visit-model";

/** Only the server-authorized correction supplies the client context. */
export function legacyDisplayClientId(record: RecordData): string {
  return record.module === "legacy_visits"
    ? visitReferenceId(effectiveLegacyValues(record).clientId) ?? ""
    : "";
}

export function sourcePriceMinor(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const text = String(value).trim().replace(/[\s\u00a0\u202f]/g, "").replace(",", ".");
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? minor.toString() : null;
}

/** XLS prices are rubles. Unknown quantities and durations stay unknown. */
export function legacyDisplayItems(record: RecordData): RecordData[] {
  let source = record.services_json;
  if (typeof source === "string") {
    try { source = JSON.parse(source); } catch { source = []; }
  }
  if (!Array.isArray(source)) source = [];
  const names = effectiveLegacyValues(record).serviceNames;
  const rows: unknown[] = source as unknown[];
  return names.flatMap((name, index) => {
    const row = rows.length === names.length ? rows[index] : null;
    if (!name) return [];
    const fields: Record<string, unknown> = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
    return [{
      module: "legacy_visits",
      recordID: `${record.recordID}:${index}`,
      revision: record.revision,
      network_id: record.network_id,
      branch_id: record.branch_id,
      name_snapshot: name,
      base_unit_price_minor: sourcePriceMinor(fields.base_price_rub),
      final_amount_minor: sourcePriceMinor(fields.final_price_rub),
      quantity: null,
      duration_minutes: null,
    }];
  });
}
