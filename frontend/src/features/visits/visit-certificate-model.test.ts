import assert from "node:assert/strict";
import test from "node:test";
import type { Schema } from "@/lib/types";
import {
  packageScope,
  type PackageSnapshot,
} from "@/features/pages/client-packages-model";
import { visitCertificateRows } from "./visit-certificate-model";
const context = {
  userId: "7",
  networkId: "1",
  branchId: "2",
  clientId: "3",
  timeZone: "Europe/Moscow",
  schema: {
    actor: { superuser: true },
    permissions: { actions: [] },
    modules: [],
  } as unknown as Schema,
};
const product = {
  module: "client_products",
  recordID: "10",
  revision: 1,
  network_id: "1",
  client_id: "3",
  kind: "certificate",
  name_snapshot: "Сертификат",
  code: "CERT",
  state: "active",
};
function snapshot(): PackageSnapshot {
  return {
    scope: packageScope(context),
    products: [product],
    sources: [],
    canReadUnits: true,
    units: [
      {
        module: "client_product_units",
        recordID: "11",
        revision: 1,
        network_id: "1",
        client_product_id: "10",
        unit_kind: "money",
        remaining_minor: "250001",
      },
    ],
  };
}
test("certificate shows authoritative integer money and never derives from source", () => {
  const rows = visitCertificateRows(snapshot(), context);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].balances, [
    { label: "Номинал", amountMinor: "250001" },
  ]);
});
test("certificate scope, parent, module, network and unit kind remain strict", () => {
  assert.deepEqual(
    visitCertificateRows({ ...snapshot(), scope: "old" }, context),
    [],
  );
  for (const patch of [
    { network_id: "9" },
    { module: "visits" },
    { unit_kind: "procedure" },
    { remaining_minor: "1.50" },
    { client_product_id: "99" },
  ]) {
    const data = snapshot();
    data.units[0] = { ...data.units[0], ...patch };
    assert.throws(() => visitCertificateRows(data, context));
  }
  const data = snapshot();
  data.products[0] = { ...product, client_id: "9" };
  assert.throws(() => visitCertificateRows(data, context));
});
test("missing units access shows unavailable instead of invented money", () => {
  const data = snapshot();
  data.units = [];
  data.canReadUnits = false;
  const rows = visitCertificateRows(data, context);
  assert.equal(rows[0].balancesUnavailable, true);
  assert.deepEqual(rows[0].balances, []);
});
