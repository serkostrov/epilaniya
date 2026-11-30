import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { Database, identifier } from "../../modules/domain/store.mjs";
import {
  buildAccountingPlan,
  buildAttributionPlan,
  reportingHandlers,
  scopedReconciliationIssues,
} from "../../modules/domain/reporting/reporting.mjs";
import { ReportSpool, ensureReportStorage, insertReportRows } from "../../modules/domain/reporting/report-storage.mjs";

const live = process.env.EPILANIYA_LIVE_REPORTING === "1";

async function withRollback(fn) {
  const fixture = JSON.parse(fs.readFileSync(".runtime/test-fixture.json", "utf8"));
  const db = new Database();
  const rollback = new Error("intentional report scalability test rollback");
  try {
    await assert.rejects(
      db.transaction(
        async (tx) => {
          await fn(tx, fixture);
          throw rollback;
        },
        { actorId: fixture.adminId, networkId: fixture.networkId },
      ),
      (error) => error === rollback,
    );
  } finally {
    await db.close();
  }
}

test(
  "ReportSpool keeps ordinal 9 and 10 in numeric order across bounded pages",
  { skip: !live },
  async () => {
    await withRollback(async (tx) => {
      const spool = await ReportSpool.create(tx);
      const source = Array.from({ length: 12 }, (_, index) => ({
        key: `TEST-SPOOL-${index + 1}`,
        amount_minor: "1",
        ...(index >= 10 ? { reverse_key: `TEST-SPOOL-${index - 9}` } : {}),
      }));
      await spool.add(source);

      const batches = [];
      for await (const batch of spool.batches("entry", 3)) batches.push(batch);
      const rows = batches.flat();
      assert.equal(batches.length, 5);
      assert.deepEqual(rows.map((row) => row.key), source.map((row) => row.key));
      assert.equal(rows[8].key, "TEST-SPOOL-9");
      assert.equal(rows[9].key, "TEST-SPOOL-10");
      assert.ok(rows.slice(0, 10).every((row) => !row.reverse_key));
      assert.ok(rows.slice(10).every((row) => row.reverse_key));
    });
  },
);

test(
  "insertReportRows validates network and references before bulk output",
  { skip: !live },
  async () => {
    await withRollback(async (tx, fixture) => {
      const client = (await tx.list("clients", { limit: 1 }))[0];
      const policy = await tx.get("attribution_policies", fixture.attributionPolicyIds[0]);
      const channel = await tx.get("channels", fixture.channelId);
      const branch = await tx.get("branches", fixture.branchA);
      assert.ok(client && policy && channel && branch);

      const run = await tx.create("calculation_runs", {
        kind: "attribution",
        state: "succeeded",
        period_from: "2026-09-01",
        period_to: "2026-09-30",
        scope_json: { basis: "sales" },
        policy_versions_json: {},
        source_watermark: { format: "TEST" },
      });
      const base = {
        network_id: tx.networkId,
        policy_id: policy.recordID,
        source_entity: "TEST",
        source_record_id: "TEST-SOURCE-1",
        client_id: client.recordID,
        channel_id: channel.recordID,
        weight_bps: "10000",
        amount_minor: "1",
        branch_id: branch.recordID,
        occurred_at: "2026-09-10T10:00:00.000Z",
        calculation_run_id: run.recordID,
      };

      const foreignNetwork = tx.networkId === "1" ? "2" : "1";
      await assert.rejects(
        insertReportRows(tx, "attribution_entries", [{ ...base, network_id: foreignNetwork }]),
        (error) => error.code === "NETWORK_FORBIDDEN",
      );
      await assert.rejects(
        insertReportRows(tx, "attribution_entries", [
          { ...base, source_record_id: "TEST-SOURCE-MISSING", channel_id: "999999999999999999" },
        ]),
        (error) => error.code === "NOT_FOUND" && error.details.module === "channels",
      );

      const created = await insertReportRows(tx, "attribution_entries", [base]);
      assert.equal(created.length, 1);
      assert.equal(created[0].network_id, tx.networkId);
      assert.equal(created[0].calculation_run_id, run.recordID);
    });
  },
);

async function listSnapshot(tx, handles) {
  const snapshot = {};
  for (const handle of handles) snapshot[handle] = await tx.list(handle, { limit: 1000 });
  return snapshot;
}

test(
  "production accounting and attribution totals match pure plans on the TEST selection",
  { skip: !live },
  async () => {
    await withRollback(async (tx, fixture) => {
      const period = {
        periodFrom: "2026-09-01",
        periodTo: "2026-09-30",
        mode: "preview",
      };
      const actor = {
        id: fixture.adminId,
        networkId: fixture.networkId,
        roles: ["owner"],
        branches: [fixture.branchA, fixture.branchB],
        superuser: true,
      };
      const accountingHandles = [
        "sales",
        "sale_items",
        "service_deliveries",
        "refunds",
        "refund_items",
        "money_movements",
        "payment_allocations",
        "receivables",
        "expenses",
        "client_products",
        "client_product_units",
        "product_movements",
      ];
      const accountingData = await listSnapshot(tx, accountingHandles);
      const accountingPolicy = await tx.get("accounting_policies", fixture.accountingPolicyId);
      const pureAccounting = buildAccountingPlan(accountingData, accountingPolicy, {
        from: period.periodFrom,
        to: period.periodTo,
        start: `${period.periodFrom}T00:00:00.000Z`,
        end: "2026-10-01T00:00:00.000Z",
      }, null);
      const productionAccounting = await reportingHandlers["WF-31"](tx, actor, {
        ...period,
        policyId: fixture.accountingPolicyId,
      });
      assert.deepEqual(productionAccounting.totals, pureAccounting.totals);
      assert.equal(productionAccounting.entryCount, pureAccounting.entries.length);

      const attributionHandles = [
        "clients",
        "channels",
        "touchpoints",
        "sales",
        "sale_items",
        "refunds",
        "refund_items",
        "money_movements",
        "receivables",
        "payment_allocations",
        "accounting_entries",
        "calculation_runs",
        "visits",
        "lifecycle_states",
        "service_deliveries",
        "product_movements",
        "client_product_units",
        "client_products",
      ];
      const attributionData = await listSnapshot(tx, attributionHandles);
      const policies = [];
      for (const id of fixture.attributionPolicyIds)
        policies.push(await tx.get("attribution_policies", id));
      const pureAttribution = buildAttributionPlan(attributionData, policies, {
        basis: "sales",
      }, {
        from: period.periodFrom,
        to: period.periodTo,
        start: `${period.periodFrom}T00:00:00.000Z`,
        end: "2026-10-01T00:00:00.000Z",
      }, null);
      const productionAttribution = await reportingHandlers["WF-32"](tx, actor, {
        ...period,
        basis: "sales",
        policyIds: fixture.attributionPolicyIds,
      });
      assert.deepEqual(productionAttribution.totals, pureAttribution.totals);
      assert.equal(productionAttribution.entryCount, pureAttribution.entries.length);
    });
  },
);

test(
  "cash attribution keeps a sale-linked movement with no client id",
  { skip: !live },
  async () => {
    await withRollback(async (tx, fixture) => {
      const actor = {
        id: fixture.adminId,
        networkId: fixture.networkId,
        roles: ["owner"],
        branches: [fixture.branchA, fixture.branchB],
        superuser: true,
      };
      const sale = (await tx.list("sales", { limit: 100000 })).find(
        (row) => row.state === "posted" && row.client_id && row.branch_id === fixture.branchA,
      );
      const operation = (await tx.list("business_operations", { limit: 1 }))[0];
      assert.ok(sale && operation);
      const movement = await tx.create("money_movements", {
        kind: "receipt",
        cash_account_id: fixture.accountA,
        cash_branch_id: fixture.branchA,
        sale_id: sale.recordID,
        category_id: fixture.incomeCategoryId,
        amount_minor: "37",
        occurred_at: "2026-09-16T10:00:00.000Z",
        posted_at: "2026-09-16T10:00:00.000Z",
        state: "posted",
        operation_id: operation.recordID,
        provider_payment_id: `TEST-REPORT-${randomUUID()}`,
      });

      const period = {
        periodFrom: "2026-09-01",
        periodTo: "2026-09-30",
        mode: "preview",
      };
      const attributionHandles = [
        "clients",
        "channels",
        "touchpoints",
        "sales",
        "sale_items",
        "refunds",
        "refund_items",
        "money_movements",
        "receivables",
        "payment_allocations",
        "accounting_entries",
        "calculation_runs",
        "visits",
        "lifecycle_states",
        "service_deliveries",
        "product_movements",
        "client_product_units",
        "client_products",
      ];
      const data = await listSnapshot(tx, attributionHandles);
      const policies = [];
      for (const id of fixture.attributionPolicyIds)
        policies.push(await tx.get("attribution_policies", id));
      const pure = buildAttributionPlan(
        data,
        policies,
        { basis: "cash" },
        {
          from: period.periodFrom,
          to: period.periodTo,
          start: `${period.periodFrom}T00:00:00.000Z`,
          end: "2026-10-01T00:00:00.000Z",
        },
        null,
      );
      assert.ok(
        pure.entries.some(
          (entry) => entry.source_entity === "money_movements" && entry.source_record_id === movement.recordID,
        ),
      );

      const production = await reportingHandlers["WF-32"](tx, actor, {
        ...period,
        basis: "cash",
        policyIds: fixture.attributionPolicyIds,
      });
      assert.deepEqual(production.totals, pure.totals);
      assert.equal(production.entryCount, pure.entries.length);
    });
  },
);

test(
  "cash attribution keeps a fully unlinked receipt in the unassigned batch",
  { skip: !live },
  async () => {
    await withRollback(async (tx, fixture) => {
      const actor = {
        id: fixture.adminId,
        networkId: fixture.networkId,
        roles: ["owner"],
        branches: [fixture.branchA, fixture.branchB],
        superuser: true,
      };
      const operation = (await tx.list("business_operations", { limit: 1 }))[0];
      assert.ok(operation);
      const movement = await tx.create("money_movements", {
        kind: "receipt",
        cash_account_id: fixture.accountA,
        cash_branch_id: fixture.branchA,
        category_id: fixture.incomeCategoryId,
        amount_minor: "41",
        occurred_at: "2026-09-17T10:00:00.000Z",
        posted_at: "2026-09-17T10:00:00.000Z",
        state: "posted",
        operation_id: operation.recordID,
        provider_payment_id: `TEST-REPORT-UNASSIGNED-${randomUUID()}`,
      });
      assert.equal(movement.client_id, undefined);
      assert.equal(movement.sale_id, undefined);
      assert.equal(movement.visit_id, undefined);

      const period = {
        periodFrom: "2026-09-01",
        periodTo: "2026-09-30",
        mode: "preview",
      };
      const attributionHandles = [
        "clients",
        "channels",
        "touchpoints",
        "sales",
        "sale_items",
        "refunds",
        "refund_items",
        "money_movements",
        "receivables",
        "payment_allocations",
        "accounting_entries",
        "calculation_runs",
        "visits",
        "lifecycle_states",
        "service_deliveries",
        "product_movements",
        "client_product_units",
        "client_products",
      ];
      const data = await listSnapshot(tx, attributionHandles);
      const policies = [];
      for (const id of fixture.attributionPolicyIds)
        policies.push(await tx.get("attribution_policies", id));
      const pure = buildAttributionPlan(
        data,
        policies,
        { basis: "cash" },
        {
          from: period.periodFrom,
          to: period.periodTo,
          start: `${period.periodFrom}T00:00:00.000Z`,
          end: "2026-10-01T00:00:00.000Z",
        },
        null,
      );
      assert.ok(
        pure.entries.some(
          (entry) => entry.source_entity === "money_movements" && entry.source_record_id === movement.recordID,
        ),
      );

      const production = await reportingHandlers["WF-32"](tx, actor, {
        ...period,
        basis: "cash",
        policyIds: fixture.attributionPolicyIds,
      });
      assert.deepEqual(production.totals, pure.totals);
      assert.equal(production.entryCount, pure.entries.length);
    });
  },
);

test(
  "reconciliation reports an orphan allocation outside the client closure",
  { skip: !live },
  async () => {
    await withRollback(async (tx, fixture) => {
      await ensureReportStorage(tx);
      const operation = (await tx.list("business_operations", { limit: 1 }))[0];
      assert.ok(operation);
      const allocationModule = tx.module("payment_allocations");
      const allocationId = (await tx.query("SELECT nextval('epilaniya_record_id_seq')::text AS id")).rows[0].id;
      const values = {
        network_id: [tx.networkId],
        money_movement_id: ["999999999999999997"],
        receivable_id: ["999999999999999996"],
        amount_minor: ["1"],
        allocated_at: ["2026-09-18T10:00:00.000Z"],
        operation_id: [operation.recordID],
      };
      await tx.query(
        `INSERT INTO ${identifier(allocationModule.table)} (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,created_by,"values") VALUES ($1,$2,$3,1,$6::jsonb,$4,now(),$4,$5::jsonb)`,
        [
          allocationId,
          allocationModule.moduleID,
          tx.registry.namespaceID,
          tx.actorId,
          JSON.stringify(values),
          JSON.stringify({ epilaniyaBranchIds: [] }),
        ],
      );

      const actor = {
        id: fixture.adminId,
        networkId: fixture.networkId,
        roles: ["owner"],
        branches: [fixture.branchA, fixture.branchB],
        superuser: true,
      };
      const result = await reportingHandlers["WF-28"](tx, actor, {
        periodFrom: "2026-09-01",
        periodTo: "2026-09-30",
      });
      const orphanIssues = result.report.issues.filter((issue) => issue.id === allocationId);
      assert.deepEqual(orphanIssues, [
        {
          code: "ALLOCATION_WITHOUT_POSTED_PAYMENT",
          entity: "payment_allocations",
          id: allocationId,
        },
      ]);
      assert.deepEqual(await scopedReconciliationIssues(tx, actor, [fixture.branchA], orphanIssues), []);
      await tx.query(`UPDATE ${identifier(allocationModule.table)} SET meta=$1::jsonb WHERE id=$2::numeric`, [JSON.stringify({epilaniyaBranchIds:[fixture.branchB]}),allocationId]);
      assert.deepEqual(await scopedReconciliationIssues(tx, actor, [fixture.branchA], orphanIssues), []);
      await tx.query(`UPDATE ${identifier(allocationModule.table)} SET meta=$1::jsonb WHERE id=$2::numeric`, [JSON.stringify({epilaniyaBranchIds:[fixture.branchA]}),allocationId]);
      assert.deepEqual(await scopedReconciliationIssues(tx, actor, [fixture.branchA], orphanIssues), orphanIssues);
    });
  },
);
