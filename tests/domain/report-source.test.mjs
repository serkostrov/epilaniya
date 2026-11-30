import test from "node:test";
import assert from "node:assert/strict";
import {
  definitions,
} from "../../modules/domain/config.mjs";
import {
  loadClientReportBatch,
  loadCertificateReportDependencies,
  readReportRows,
  scanReportRows,
} from "../../modules/domain/reporting/report-source.mjs";

const registry = {
  namespaceID: "77",
  modules: Object.fromEntries(
    Object.keys(definitions).map((handle, index) => [
      handle,
      { moduleID: String(index + 1000), table: "report_source_test" },
    ]),
  ),
};

function encodedValues(handle, data) {
  const values = { network_id: [String(data.network_id ?? "10")] };
  for (const field of definitions[handle].fields) {
    if (field.name === "network_id" || data[field.name] === undefined) continue;
    const value = data[field.name];
    const multi = field.multi || field.logical_type?.startsWith("RS:") || field.logical_type === "FS";
    const valuesForField = multi ? (Array.isArray(value) ? value : [value]) : [value];
    values[field.name] = valuesForField.map((item) =>
      field.logical_type === "J" ? JSON.stringify(item) : String(item),
    );
  }
  return values;
}

function raw(handle, id, data = {}) {
  return {
    id: String(id),
    revision: 1,
    rel_module: registry.modules[handle].moduleID,
    rel_namespace: registry.namespaceID,
    deleted_at: null,
    values: encodedValues(handle, data),
  };
}

function valueOf(tx, handle, id, field) {
  return tx.rows.get(handle)?.get(String(id))?.values?.[field]?.[0] ?? null;
}

function matchesClient(tx, handle, id, clientIds, seen = new Set()) {
  const key = `${handle}/${id}`;
  if (seen.has(key)) return false;
  seen.add(key);
  if (handle === "clients") return clientIds.has(String(id));
  if (definitions[handle].fields.some((field) => field.name === "client_id")) {
    if (clientIds.has(valueOf(tx, handle, id, "client_id"))) return true;
  }
  const parent = (parentHandle, parentField) =>
    matchesClient(
      tx,
      parentHandle,
      valueOf(tx, handle, id, parentField),
      clientIds,
      new Set(seen),
    );
  switch (handle) {
    case "sale_items":
      return parent("sales", "sale_id");
    case "refund_items":
      return parent("refunds", "refund_id");
    case "refunds":
      return parent("sales", "sale_id");
    case "receivables":
      return parent("sale_items", "sale_item_id");
    case "payment_allocations":
      return parent("receivables", "receivable_id") || parent("money_movements", "money_movement_id");
    case "client_products":
      return parent("sale_items", "sale_item_id");
    case "client_product_units":
      return parent("client_products", "client_product_id");
    case "product_movements":
      return parent("client_product_units", "unit_id");
    case "service_deliveries":
      return parent("visits", "visit_id") || parent("sale_items", "sale_item_id");
    case "money_movements": {
      const allocatedToClient = [
        ...(tx.rows.get("payment_allocations")?.values() ?? []),
      ].some((allocation) => {
        const movementId = valueOf(tx, "payment_allocations", allocation.id, "money_movement_id");
        const receivableId = valueOf(tx, "payment_allocations", allocation.id, "receivable_id");
        return (
          movementId === String(id) &&
          matchesClient(tx, "receivables", receivableId, clientIds, new Set(seen))
        );
      });
      const refundedForClient = [
        ...(tx.rows.get("refunds")?.values() ?? []),
      ].some((refund) => {
        const movementId = valueOf(tx, "refunds", refund.id, "money_movement_id");
        return (
          movementId === String(id) &&
          matchesClient(tx, "refunds", refund.id, clientIds, new Set(seen))
        );
      });
      return parent("sales", "sale_id") || parent("visits", "visit_id") || allocatedToClient || refundedForClient;
    }
    default:
      return false;
  }
}

class FakeQueryTx {
  constructor() {
    this.registry = registry;
    this.networkId = "10";
    this.rows = new Map();
    this.queries = [];
  }

  module(handle) {
    return { definition: definitions[handle], ...registry.modules[handle] };
  }

  add(handle, id, data = {}) {
    if (!this.rows.has(handle)) this.rows.set(handle, new Map());
    this.rows.get(handle).set(String(id), raw(handle, id, data));
  }

  async query(sql, args) {
    this.queries.push({ sql, args });
    const moduleID = String(args[0]);
    const handle = Object.entries(registry.modules).find(([, module]) => module.moduleID === moduleID)?.[0];
    const cursor = BigInt(args[3]);
    const limit = Number(args[args.length - 1]);
    let selected = [...(this.rows.get(handle)?.values() ?? [])].filter(
      (row) => String(row.values.network_id?.[0]) === this.networkId && BigInt(row.id) > cursor,
    );

    const idMatch = sql.match(/r\.id=ANY\(\$(\d+)::bigint\[\]\)/);
    if (idMatch) {
      const ids = new Set(args[Number(idMatch[1]) - 1].map(String));
      selected = selected.filter((row) => ids.has(String(row.id)));
    }
    const whereArrays = sql.includes('IN (SELECT ') ? [] : [...sql.matchAll(/r\."values"->'([^']+)'->>0=ANY\(\$(\d+)::text\[\]\)/g)];
    for (const match of whereArrays) {
      const values = new Set(args[Number(match[2]) - 1].map(String));
      selected = selected.filter((row) => values.has(row.values[match[1]]?.[0]));
    }
    const textAnyMatches = [...sql.matchAll(/ANY\(\$(\d+)::text\[\]\)/g)].filter(match => !whereArrays.some(where => where[2] === match[1]));
    if (textAnyMatches.length) {
      const clientIds = new Set(args[Number(textAnyMatches[0][1]) - 1].map(String));
      selected = selected.filter((row) => matchesClient(this, handle, row.id, clientIds));
    }
    for (const match of sql.matchAll(/r\."values"->'([^']+)'->>0\s*=\s*\$(\d+)/g)) {
      const field = match[1];
      const expected = String(args[Number(match[2]) - 1]);
      selected = selected.filter((row) => String(row.values[field]?.[0]) === expected);
    }
    for (const match of sql.matchAll(/r\."values"->'([^']+)'->>0\s+IS\s+NULL/g)) {
      selected = selected.filter((row) => row.values[match[1]]?.[0] === undefined);
    }
    selected.sort((left, right) => Number(left.id) - Number(right.id));
    return { rows: selected.slice(0, limit) };
  }
}

function seedClientClosure(tx) {
  tx.add("clients", "1", { full_name: "Клиент 1" });
  tx.add("clients", "2", { full_name: "Клиент 2" });
  tx.add("sales", "10", { client_id: "1" });
  tx.add("sales", "11", { client_id: "2" });
  tx.add("sale_items", "20", { sale_id: "10" });
  tx.add("sale_items", "21", { sale_id: "11" });
  tx.add("refunds", "30", { client_id: "1", sale_id: "10" });
  tx.add("refunds", "31", { client_id: "2", sale_id: "11" });
  tx.add("refunds", "32", { sale_id: "10", money_movement_id: "65" });
  tx.add("refund_items", "40", { refund_id: "30", sale_item_id: "20" });
  tx.add("refund_items", "41", { refund_id: "31", sale_item_id: "21" });
  tx.add("refund_items", "42", { refund_id: "32", sale_item_id: "20" });
  tx.add("receivables", "50", { client_id: "1" });
  tx.add("receivables", "51", { client_id: "2" });
  tx.add("receivables", "52", { sale_item_id: "20" });
  tx.add("money_movements", "60", { client_id: "1" });
  tx.add("money_movements", "61", { client_id: "2" });
  tx.add("money_movements", "62", { sale_id: "10" });
  tx.add("money_movements", "63", { visit_id: "110" });
  tx.add("money_movements", "64");
  tx.add("money_movements", "65");
  tx.add("payment_allocations", "70", { receivable_id: "50", money_movement_id: "60" });
  tx.add("payment_allocations", "71", { receivable_id: "51", money_movement_id: "61" });
  tx.add("payment_allocations", "72", { money_movement_id: "62" });
  tx.add("payment_allocations", "73", { receivable_id: "52", money_movement_id: "64" });
  tx.add("client_products", "80", { client_id: "1", sale_item_id: "20" });
  tx.add("client_products", "81", { client_id: "2", sale_item_id: "21" });
  tx.add("client_products", "82", { sale_item_id: "20" });
  tx.add("client_product_units", "90", { client_product_id: "80" });
  tx.add("client_product_units", "91", { client_product_id: "81" });
  tx.add("client_product_units", "92", { client_product_id: "82" });
  tx.add("product_movements", "100", { unit_id: "90" });
  tx.add("product_movements", "101", { unit_id: "91" });
  tx.add("product_movements", "102", { unit_id: "92" });
  tx.add("visits", "110", { client_id: "1" });
  tx.add("visits", "111", { client_id: "2" });
  tx.add("service_deliveries", "120", { visit_id: "110" });
  tx.add("service_deliveries", "121", { sale_item_id: "21" });
  tx.add("service_deliveries", "122", { sale_item_id: "20" });
  tx.add("service_deliveries", "123", { client_id: "1" });
  tx.add("service_deliveries", "124", { client_id: "2" });
  tx.add("accounting_entries", "130", { client_id: "1", calculation_run_id: "900" });
  tx.add("accounting_entries", "131", { client_id: "1", calculation_run_id: "901" });
  tx.add("accounting_entries", "132", { client_id: "2", calculation_run_id: "900" });
  tx.add("channels", "150", { code: "demo", name: "Demo" });
}

test("report reader uses bounded keyset pages and validates source fields", async () => {
  const tx = new FakeQueryTx();
  tx.add("sales", "2", { state: "posted" });
  tx.add("sales", "7", { state: "posted" });
  tx.add("sales", "9", { state: "posted" });

  const rows = await readReportRows(tx, "sales", { pageSize: 2, where: { state: "posted" } });
  assert.deepEqual(rows.map((row) => row.recordID), ["2", "7", "9"]);
  assert.equal(tx.queries.length, 2);
  assert.equal(tx.queries[1].args[3], "7");
  for (const query of tx.queries) {
    assert.match(query.sql, /r\.rel_module=\$1/);
    assert.match(query.sql, /r\.rel_namespace=\$2/);
    assert.match(query.sql, /r\.deleted_at IS NULL/);
    assert.match(query.sql, /r\.id>\$4::bigint/);
    assert.match(query.sql, /ORDER BY r\.id ASC/);
    assert.match(query.sql, /LIMIT \$\d+::integer/);
  }

  const invalid = new FakeQueryTx();
  await assert.rejects(
    async () => {
      for await (const _row of scanReportRows(invalid, "sales", { where: { absent: "x" } })) {
        // The iterator must fail before issuing a query.
      }
    },
    (error) => error.code === "REPORT_WHERE_FIELD_UNKNOWN",
  );
  assert.equal(invalid.queries.length, 0);
});

test('certificate payroll dependencies load bearer product and all links to the sold service', async () => {
  const tx = new FakeQueryTx();
  tx.add('client_product_units','90',{client_product_id:'80',unit_kind:'money'});
  tx.add('client_products','80',{client_id:'2',kind:'certificate'});
  tx.add('product_movements','100',{unit_id:'90',kind:'consume'});
  tx.add('service_deliveries','120',{sale_item_id:'20'});
  tx.add('visit_items','110',{sale_item_id:'20'});
  const result = await loadCertificateReportDependencies(tx,{
    certificate_allocations:[{unit_id:'90'}], sale_items:[{recordID:'20',kind:'service'}],
  });
  assert.deepEqual(result.client_products.map(row=>row.recordID),['80']);
  assert.deepEqual(result.client_product_units.map(row=>row.recordID),['90']);
  assert.deepEqual(result.product_movements.map(row=>row.recordID),['100']);
  assert.deepEqual(result.service_deliveries.map(row=>row.recordID),['120']);
  assert.deepEqual(result.visit_items.map(row=>row.recordID),['110']);
});

test("scanReportRows keeps client and id scopes parameterized", async () => {
  const tx = new FakeQueryTx();
  tx.add("sales", "10", { client_id: "1" });
  tx.add("sales", "11", { client_id: "2" });
  const rows = await readReportRows(tx, "sales", { clientIds: ["1"] });
  assert.deepEqual(rows.map((row) => row.recordID), ["10"]);
  assert.match(tx.queries[0].sql, /ANY\(\$5::text\[\]\)/);
  assert.deepEqual(tx.queries[0].args[4], ["1"]);
  assert.doesNotMatch(tx.queries[0].sql, /client_id[^$]*1/);
});

test("loadClientReportBatch follows full client dependency closure and selected filters", async () => {
  const tx = new FakeQueryTx();
  seedClientClosure(tx);
  const handles = [
    "clients",
    "sales",
    "sale_items",
    "refunds",
    "refund_items",
    "receivables",
    "money_movements",
    "payment_allocations",
    "client_products",
    "client_product_units",
    "product_movements",
    "visits",
    "service_deliveries",
    "accounting_entries",
    "channels",
  ];
  const rows = await loadClientReportBatch(tx, handles, ["1"], {
    whereByHandle: { accounting_entries: { calculation_run_id: "900" } },
  });

  assert.deepEqual(rows.clients.map((row) => row.recordID), ["1"]);
  assert.deepEqual(rows.sales.map((row) => row.recordID), ["10"]);
  assert.deepEqual(rows.sale_items.map((row) => row.recordID), ["20"]);
  assert.deepEqual(rows.refunds.map((row) => row.recordID), ["30", "32"]);
  assert.deepEqual(rows.refund_items.map((row) => row.recordID), ["40", "42"]);
  assert.deepEqual(rows.receivables.map((row) => row.recordID), ["50", "52"]);
  assert.deepEqual(rows.money_movements.map((row) => row.recordID), ["60", "62", "63", "64", "65"]);
  assert.deepEqual(rows.payment_allocations.map((row) => row.recordID), ["70", "72", "73"]);
  assert.deepEqual(rows.client_products.map((row) => row.recordID), ["80", "82"]);
  assert.deepEqual(rows.client_product_units.map((row) => row.recordID), ["90", "92"]);
  assert.deepEqual(rows.product_movements.map((row) => row.recordID), ["100", "102"]);
  assert.deepEqual(rows.visits.map((row) => row.recordID), ["110"]);
  assert.deepEqual(rows.service_deliveries.map((row) => row.recordID), ["120", "122", "123"]);
  assert.deepEqual(rows.accounting_entries.map((row) => row.recordID), ["130"]);
  assert.deepEqual(rows.channels.map((row) => row.recordID), ["150"]);

  const moneyQuery = tx.queries.find(
    (query) => query.args[0] === registry.modules.money_movements.moduleID,
  );
  assert.ok(moneyQuery);
  assert.ok(moneyQuery.args.includes(registry.modules.payment_allocations.moduleID));
  assert.ok(moneyQuery.args.includes(registry.modules.receivables.moduleID));
  assert.ok(moneyQuery.args.includes(registry.modules.refunds.moduleID));
  assert.match(moneyQuery.sql, /::numeric END\) IN \(SELECT p\.id FROM/);
  assert.doesNotMatch(moneyQuery.sql, /p\.id::text=/);

  const accountingQuery = tx.queries.find((query) => query.sql.includes("calculation_run_id"));
  assert.ok(accountingQuery);
  assert.deepEqual(accountingQuery.args.at(-2), ["1"]);
  assert.ok(tx.queries.some((query) => query.sql.includes("IN (SELECT ")));
});

test("loadClientReportBatch fails closed for an unsupported source", async () => {
  const tx = new FakeQueryTx();
  await assert.rejects(
    loadClientReportBatch(tx, ["expenses"], ["1"]),
    (error) => error.code === "REPORT_BATCH_HANDLE_UNSUPPORTED",
  );
  assert.equal(tx.queries.length, 0);
});
