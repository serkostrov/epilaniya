import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@/lib/api";
import type { RecordData, Schema } from "@/lib/types";
import {
  clientPackageRows,
  loadClientPackages,
  packageScope,
  resolvePackageSale,
  type PackageContext,
  type PackageSnapshot,
} from "./client-packages-model";

const context: PackageContext = {
  userId: "9",
  networkId: "1",
  branchId: "3",
  clientId: "2",
  timeZone: "Europe/Moscow",
  schema: {
    workflows: [],
    modules: ["client_products", "sale_items", "sales"].map((handle) => ({
      handle,
      label: handle,
      fields: [],
      writeMode: "command",
    })),
    permissions: {
      actions: ["WF-09"],
      editableModules: [],
      readableModules: ["client_products", "sale_items", "sales"],
    },
    actor: {
      id: "9",
      networkId: "1",
      roles: [],
      branches: ["3"],
      superuser: false,
    },
  } as Schema,
};
const item: RecordData = {
  module: "sale_items",
  recordID: "6",
  revision: 1,
  network_id: "1",
  sale_id: "4",
};
const sale: RecordData = {
  module: "sales",
  recordID: "4",
  revision: 1,
  network_id: "1",
  client_id: "2",
  branch_id: "3",
  state: "posted",
};
const product: RecordData = {
  module: "client_products",
  recordID: "7",
  revision: 1,
  network_id: "1",
  client_id: "2",
  sale_item_id: "6",
  kind: "package",
  state: "active",
  name_snapshot: "Абонемент",
  code: "P1",
};
const reader =
  (rows: RecordData[]) =>
  async <T>(path: string): Promise<T> =>
    rows.find((row) =>
      path.includes(`/records/${row.module}/${row.recordID}?`),
    ) as T;

test("package original sale uses only retained sale-item ID and authorized client/network/branch chain", async () => {
  assert.deepEqual(
    await resolvePackageSale("6", context, reader([item, sale])),
    { saleItemId: "6", saleId: "4" },
  );
  for (const broken of [
    { ...sale, client_id: "99" },
    { ...sale, branch_id: "99" },
    { ...sale, network_id: "99" },
    { ...sale, recordID: "99" },
  ])
    assert.equal(
      await resolvePackageSale(
        "6",
        context,
        async <T>(path: string) =>
          (path.includes("sale_items") ? item : broken) as T,
      ),
      null,
    );
  assert.equal(
    await resolvePackageSale(
      "6",
      context,
      async <T>(path: string) =>
        (path.includes("sale_items") ? { ...item, sale_id: 4 } : sale) as T,
    ),
    null,
  );
  let called = false;
  assert.equal(
    await resolvePackageSale("", context, async <T>() => {
      called = true;
      return sale as T;
    }),
    null,
  );
  assert.equal(called, false);
  assert.equal(
    await resolvePackageSale("6", context, async () => {
      throw new ApiError(403, "FORBIDDEN", "Нет доступа");
    }),
    null,
  );
  await assert.rejects(
    resolvePackageSale("6", context, async () => {
      throw new ApiError(503, "UNAVAILABLE", "Сервер недоступен");
    }),
  );
});
test("package view retains original item ID; opening balance has no fabricated sale", () => {
  const snapshot: PackageSnapshot = {
    scope: packageScope(context),
    products: [product],
    sources: [],
    units: [],
    canReadUnits: false,
    originalSales: [{ saleItemId: "6", saleId: "4" }],
  };
  const row = clientPackageRows(snapshot, context)[0];
  assert.equal(row.saleItemId, "6");
  assert.equal(row.saleId, "4");
  const opening = {
    ...product,
    sale_item_id: undefined,
    configuration_snapshot_json: { origin: "yclients_opening_v1" },
  };
  const sourceRow = clientPackageRows(
    { ...snapshot, products: [opening] },
    context,
  )[0];
  assert.equal(sourceRow.saleItemId, undefined);
  assert.equal(sourceRow.saleId, undefined);
  assert.deepEqual(
    clientPackageRows(snapshot, { ...context, clientId: "99" }),
    [],
  );
});
test("loader does not query or manufacture sale links without a retained sale item", async () => {
  const paths: string[] = [];
  const snapshot = await loadClientPackages(
    context,
    async <T>(path: string) => {
      paths.push(path);
      return {
        records: [{ ...product, sale_item_id: undefined }],
        hasMore: false,
        nextCursor: null,
        limit: 100,
      } as T;
    },
  );
  assert.equal(paths.length, 1);
  assert.match(paths[0], /filter.client_id=2/);
  assert.deepEqual(snapshot.originalSales, []);
});
