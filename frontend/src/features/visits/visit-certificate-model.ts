import {
  clientPackageRows,
  packageScope,
  type PackageContext,
  type PackageSnapshot,
} from "@/features/pages/client-packages-model";

/** Certificates are issued client products; source package snapshots never become money balances. */
export function certificateProducts(snapshot: PackageSnapshot) {
  return snapshot.products.filter((product) => product.kind === "certificate");
}
export function visitCertificateRows(
  snapshot: PackageSnapshot,
  context: PackageContext,
) {
  if (snapshot.scope !== packageScope(context)) return [];
  const products = certificateProducts(snapshot);
  const ids = new Set(products.map((product) => product.recordID));
  for (const product of products) {
    if (
      product.module !== "client_products" ||
      product.network_id !== context.networkId ||
      product.client_id !== context.clientId ||
      product.source_snapshot_id
    )
      throw new Error("Не удалось подтвердить принадлежность сертификата");
    const units = snapshot.units.filter(
      (unit) => unit.client_product_id === product.recordID,
    );
    if (snapshot.canReadUnits && units.length !== 1)
      throw new Error("Не удалось подтвердить остаток сертификата");
    if (
      units.some(
        (unit) =>
          unit.module !== "client_product_units" ||
          unit.network_id !== context.networkId ||
          unit.unit_kind !== "money" ||
          !/^\d+$/.test(String(unit.remaining_minor ?? "")),
      )
    )
      throw new Error("Не удалось прочитать денежный остаток сертификата");
  }
  return clientPackageRows(
    {
      ...snapshot,
      products,
      sources: [],
      units: snapshot.units.filter((unit) =>
        ids.has(String(unit.client_product_id)),
      ),
    },
    context,
  );
}
