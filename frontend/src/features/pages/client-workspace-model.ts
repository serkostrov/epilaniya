import type { RecordData } from "@/lib/types";
import type {
  ClientPackageRow,
  PackageSnapshot,
} from "./client-packages-model";

export function clientWorkspaceTab(value: string | null | undefined) {
  return value &&
    [
      "visits",
      "archive",
      "sales",
      "payments",
      "products",
      "communications",
    ].includes(value)
    ? value
    : "overview";
}

/** Classification uses the product kind or the package source module, never its name. */
export function clientLoyaltyGroups(
  rows: ClientPackageRow[],
  snapshot: PackageSnapshot,
) {
  const packageRows: ClientPackageRow[] = [];
  const certificates: ClientPackageRow[] = [];
  const other: ClientPackageRow[] = [];
  for (const row of rows) {
    const sourceId = row.recordID.startsWith("source:")
      ? row.recordID.slice(7)
      : "";
    const product: RecordData | undefined = sourceId
      ? snapshot.products.find((value) => value.source_snapshot_id === sourceId)
      : snapshot.products.find(
          (value) => row.recordID === `product:${value.recordID}`,
        );
    const kind =
      product?.kind ??
      (sourceId && snapshot.sources.some((value) => value.recordID === sourceId)
        ? "package"
        : "");
    if (kind === "certificate") certificates.push(row);
    else if (kind === "package") packageRows.push(row);
    else other.push(row);
  }
  return { packages: packageRows, certificates, other };
}
