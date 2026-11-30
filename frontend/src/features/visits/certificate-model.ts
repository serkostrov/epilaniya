import { api, recordPath } from "@/lib/api";
import type { ActionOutcome, RecordData, RecordPage } from "@/lib/types";
import { canonical } from "@/features/commands/intent";
import { serviceAmount } from "@/features/finance/visit-payment-plan";

export type VisitScope = {
  actorId: string;
  networkId: string;
  branchId: string;
  clientId: string;
  visitId: string;
  visitRevision: number;
};
export type CertificateChoice = {
  productId: string;
  unitId: string;
  productRevision: number;
  unitRevision: number;
  remainingMinor: string;
  label: string;
  mode: string;
};
export type Funding = {
  saleId: string;
  clientId: string;
  branchId: string;
  saleRevision: number;
  dueRevisions: { receivableId: string; revision: number }[];
  choices: {
    kind: "cash" | "certificate" | "bonus";
    allocationId: string;
    receivableId: string;
    saleItemId: string;
    availableMinor: string;
    label: string;
  }[];
};
export type SafeOperation = {
  scope: VisitScope;
  command: "WF-08" | "WF-09" | "WF-11";
  key: string;
  request: Record<string, unknown>;
  phase: "preparation" | "execution";
};
export async function retrySafeOperation(
  operation: SafeOperation,
  io: {
    recover: (
      operation: SafeOperation,
    ) => Promise<{ certificateIntentId: string }>;
    execute: (operation: SafeOperation) => Promise<unknown>;
    save: (operation: SafeOperation) => void;
    isCurrent: () => boolean;
  },
) {
  let current = operation;
  if (current.phase === "preparation") {
    const prepared = await io.recover(current);
    if (!/^[A-Za-z0-9_-]{32}$/.test(prepared.certificateIntentId))
      throw new Error("Сервер не подтвердил подготовку сертификата");
    current = {
      ...current,
      phase: "execution",
      request: {
        ...current.request,
        certificateIntentId: prepared.certificateIntentId,
      },
    };
    io.save(current);
  }
  if (!io.isCurrent()) return null;
  const result = await io.execute(current);
  return io.isCurrent() ? result : null;
}
export const sameScope = (a: VisitScope, b: VisitScope) =>
  canonical(a) === canonical(b);
const id = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[1-9]\d{0,18}$/.test(v) &&
  BigInt(v) <= 9223372036854775807n;
const revision = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
const MAX_MINOR = 999999999999999n;
export const minor = (v: unknown) => {
  if (typeof v !== "string" || !/^\d+$/.test(v))
    throw new Error("Не удалось подтвердить сумму");
  const value = BigInt(v);
  if (value > MAX_MINOR) throw new Error("Не удалось подтвердить сумму");
  return value;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Не удалось подтвердить данные оплаты записи");
}
export async function boundedRecords(
  module: string,
  networkId: string,
  filters: Record<string, string>,
  maximum = 100,
  read: typeof api = api,
) {
  const page = await read<RecordPage>(
    recordPath(module, networkId, {
      ...Object.fromEntries(
        Object.entries(filters).map(([k, v]) => [`filter.${k}`, v]),
      ),
      limit: maximum + 1,
    }),
  );
  check(
    Array.isArray(page.records) &&
      Number.isSafeInteger(page.total) &&
      page.total <= maximum &&
      page.records.length === page.total,
  );
  const seen = new Set<string>();
  for (const r of page.records) {
    check(
      r.module === module &&
        r.network_id === networkId &&
        id(r.recordID) &&
        revision(r.revision) &&
        !seen.has(r.recordID) &&
        Object.entries(filters).every(([k, v]) => r[k] === v),
    );
    seen.add(r.recordID);
  }
  return page.records;
}
export async function visitSales(scope: VisitScope) {
  return boundedRecords(
    "sales",
    scope.networkId,
    {
      visit_id: scope.visitId,
      client_id: scope.clientId,
      branch_id: scope.branchId,
      state: "posted",
    },
    20,
  );
}
export async function saleDues(scope: VisitScope, sale: RecordData) {
  check(
    sale.network_id === scope.networkId &&
      sale.visit_id === scope.visitId &&
      sale.client_id === scope.clientId &&
      sale.branch_id === scope.branchId &&
      sale.state === "posted",
  );
  const items = await boundedRecords("sale_items", scope.networkId, {
    sale_id: sale.recordID,
  });
  const dues: RecordData[] = [];
  for (const item of items) {
    const rows = await boundedRecords("receivables", scope.networkId, {
      sale_item_id: item.recordID,
      client_id: scope.clientId,
      origin_branch_id: scope.branchId,
    });
    for (const due of rows) {
      minor(due.outstanding_minor);
      dues.push(due);
    }
    check(dues.length <= 200);
  }
  return { items, dues };
}
export function validateChoice(value: CertificateChoice): CertificateChoice {
  check(
    id(value.productId) &&
      id(value.unitId) &&
      revision(value.productRevision) &&
      revision(value.unitRevision) &&
      typeof value.label === "string" &&
      ["named", "bearer"].includes(value.mode),
  );
  check(minor(value.remainingMinor) > 0n);
  return value;
}
export function spendRequest(
  scope: VisitScope,
  saleId: string,
  choice: CertificateChoice,
  dues: RecordData[],
  amounts: Record<string, string>,
) {
  const allocations = dues.flatMap((d) => {
    const amount = minor(amounts[d.recordID] ?? "0");
    check(
      d.network_id === scope.networkId &&
        d.client_id === scope.clientId &&
        d.origin_branch_id === scope.branchId &&
        revision(d.revision),
    );
    check(amount <= minor(d.outstanding_minor));
    return amount > 0n
      ? [
          {
            receivableId: d.recordID,
            amountMinor: String(amount),
            expectedRevision: d.revision,
          },
        ]
      : [];
  });
  const total = allocations.reduce((n, a) => n + minor(a.amountMinor), 0n);
  check(
    allocations.length > 0 &&
      allocations.length <= 100 &&
      total <= minor(choice.remainingMinor),
  );
  const target = {
    clientId: scope.clientId,
    branchId: scope.branchId,
    productId: choice.productId,
    unitId: choice.unitId,
    expectedProductRevision: choice.productRevision,
    expectedUnitRevision: choice.unitRevision,
    amountMinor: String(total),
    visitId: scope.visitId,
    expectedVisitRevision: scope.visitRevision,
    allocations,
  };
  const {
    visitId: _visit,
    expectedVisitRevision: _revision,
    ...legTarget
  } = target;
  return {
    request: {
      networkId: scope.networkId,
      mode: "certificate",
      clientId: scope.clientId,
      branchId: scope.branchId,
      saleId,
      visitId: scope.visitId,
      certificateTarget: target,
    },
    leg: { kind: "spend", ...legTarget },
  };
}

type FreshSaleItem = {
  kind: "service" | "retail";
  serviceId?: string;
  retailItemId?: string;
  visitItemId: string;
  quantity: string;
  discountBps?: string;
};
export type FreshVisit = {
  visit: RecordData;
  items: RecordData[];
  lines: {
    recordID: string;
    label: string;
    amountMinor: string;
    item: FreshSaleItem;
  }[];
  totalMinor: string;
};
function checkVisit(scope: VisitScope, visit: RecordData) {
  check(
    id(scope.actorId) &&
      id(scope.networkId) &&
      id(scope.branchId) &&
      id(scope.clientId) &&
      id(scope.visitId) &&
      revision(scope.visitRevision) &&
      visit.module === "visits" &&
      visit.recordID === scope.visitId &&
      visit.network_id === scope.networkId &&
      visit.client_id === scope.clientId &&
      visit.branch_id === scope.branchId &&
      revision(visit.revision),
  );
}
export function freshVisit(
  scope: VisitScope,
  visit: RecordData,
  items: RecordData[],
): FreshVisit {
  checkVisit(scope, visit);
  check(
    visit.revision === scope.visitRevision &&
      id(visit.employee_id) &&
      (!visit.source_id || id(visit.source_id)) &&
      (!visit.lead_id || id(visit.lead_id)) &&
      Array.isArray(items) &&
      items.length > 0 &&
      items.length <= 100,
  );
  const seen = new Set<string>();
  const lines: FreshVisit["lines"] = [];
  for (const row of items) {
    check(
      row.module === "visit_items" &&
        row.network_id === scope.networkId &&
        row.visit_id === scope.visitId &&
        id(row.recordID) &&
        revision(row.revision) &&
        !seen.has(row.recordID),
    );
    seen.add(row.recordID);
    if (row.client_product_unit_id) {
      check(id(row.client_product_unit_id));
      continue;
    }
    // A fresh sale must never bill a previously linked ordinary position again.
    check(!row.sale_item_id);
    const service = id(row.service_id),
      retail = id(row.retail_item_id);
    check(
      service !== retail &&
        (!row.service_id || service) &&
        (!row.retail_item_id || retail) &&
        typeof row.base_unit_price_minor === "string" &&
        (row.quantity == null || typeof row.quantity === "string") &&
        (row.discount_bps === undefined ||
          row.discount_bps === null ||
          typeof row.discount_bps === "string"),
    );
    const quantity = (row.quantity ?? "1") as string,
      discountBps = (row.discount_bps ?? "0") as string,
      calculated = serviceAmount(
        row.base_unit_price_minor as string,
        quantity,
        discountBps,
      ),
      gross = serviceAmount(row.base_unit_price_minor as string, quantity);
    check(gross <= MAX_MINOR);
    const savedAmount = row.final_amount_minor != null;
    const amount = savedAmount ? minor(row.final_amount_minor) : calculated;
    check(amount <= gross && amount <= MAX_MINOR);
    lines.push({
      recordID: row.recordID,
      label: String(row.name_snapshot ?? (service ? "Услуга" : "Товар")),
      amountMinor: String(amount),
      item: {
        kind: service ? "service" : "retail",
        ...(service
          ? { serviceId: row.service_id as string }
          : { retailItemId: row.retail_item_id as string }),
        visitItemId: row.recordID,
        quantity,
        // WF-08 preserves the agreed final amount only when this unchanged
        // linked line has no explicit price/discount override in its wire.
        ...(savedAmount ? {} : { discountBps }),
      },
    });
  }
  const total = lines.reduce((n, line) => n + minor(line.amountMinor), 0n);
  check(lines.length > 0 && total > 0n && total <= MAX_MINOR);
  return { visit, items, lines, totalMinor: String(total) };
}
export async function loadFreshVisit(
  scope: VisitScope,
  read: typeof api = api,
) {
  const path = `/v1/records/visits/${scope.visitId}?networkId=${scope.networkId}`;
  const [visit, items] = await Promise.all([
    read<RecordData>(path),
    boundedRecords(
      "visit_items",
      scope.networkId,
      { visit_id: scope.visitId },
      100,
      read,
    ),
  ]);
  const data = freshVisit(scope, visit, items);
  const after = await read<RecordData>(path);
  checkVisit(scope, after);
  check(after.revision === visit.revision);
  return data;
}
export function freshSpendRequest(
  scope: VisitScope,
  visit: RecordData,
  items: RecordData[],
  choice: CertificateChoice,
  amounts: Record<string, string>,
) {
  validateChoice(choice);
  const data = freshVisit(scope, visit, items);
  check(
    Object.keys(amounts).every((key) =>
      data.lines.some((line) => line.recordID === key),
    ),
  );
  const allocations = data.lines.flatMap((line, index) => {
    const amount = minor(amounts[line.recordID] ?? "0");
    check(amount <= minor(line.amountMinor));
    return amount > 0n
      ? [{ lineNumber: index + 1, sequence: 1, amountMinor: String(amount) }]
      : [];
  });
  const total = allocations.reduce((n, a) => n + minor(a.amountMinor), 0n);
  check(
    total > 0n &&
      total <= minor(data.totalMinor) &&
      total <= minor(choice.remainingMinor) &&
      total <= 999999999999999n,
  );
  const legTarget = {
    productId: choice.productId,
    unitId: choice.unitId,
    clientId: scope.clientId,
    branchId: scope.branchId,
    expectedProductRevision: choice.productRevision,
    expectedUnitRevision: choice.unitRevision,
    amountMinor: String(total),
  };
  return {
    request: {
      networkId: scope.networkId,
      clientId: scope.clientId,
      branchId: scope.branchId,
      visitId: scope.visitId,
      expectedRevision: scope.visitRevision,
      sellerId: visit.employee_id as string,
      ...(visit.source_id ? { sourceId: visit.source_id as string } : {}),
      ...(visit.lead_id ? { leadId: visit.lead_id as string } : {}),
      items: data.lines.map((line) => line.item),
      certificateTarget: {
        ...legTarget,
        visitId: scope.visitId,
        expectedVisitRevision: scope.visitRevision,
      },
    },
    leg: { kind: "spend", ...legTarget, allocations },
  };
}

// A receipt identifies the committed transaction; fresh reads confirm its public records.
export async function confirmFreshSpend(
  operation: SafeOperation,
  outcome: ActionOutcome,
  read: typeof api = api,
) {
  const { scope, request } = operation;
  const target = request.certificateTarget as Record<string, unknown>;
  check(
    operation.command === "WF-08" &&
      operation.phase === "execution" &&
      request.networkId === scope.networkId &&
      request.clientId === scope.clientId &&
      request.branchId === scope.branchId &&
      request.visitId === scope.visitId &&
      request.expectedRevision === scope.visitRevision &&
      target?.clientId === scope.clientId &&
      target.branchId === scope.branchId &&
      target.visitId === scope.visitId &&
      target.expectedVisitRevision === scope.visitRevision &&
      id(target.productId) &&
      id(target.unitId) &&
      revision(target.expectedUnitRevision) &&
      outcome.ok === true &&
      id(outcome.operationId),
  );
  const receiptSale = outcome.result?.sale as RecordData | undefined,
    certificate = outcome.result?.certificate as
      | {
          productId: string;
          unitId: string;
          amountMinor: string;
          allocations: RecordData[];
        }
      | undefined;
  check(
    receiptSale?.module === "sales" &&
      id(receiptSale.recordID) &&
      certificate &&
      certificate.productId === target.productId &&
      certificate.unitId === target.unitId &&
      certificate.amountMinor === target.amountMinor &&
      Array.isArray(certificate.allocations) &&
      certificate.allocations.length > 0 &&
      certificate.allocations.length <= 100,
  );
  const seen = new Set<string>();
  let covered = 0n;
  for (const allocation of certificate!.allocations) {
    check(
      allocation.module === "certificate_allocations" &&
        id(allocation.recordID) &&
        !seen.has(allocation.recordID) &&
        allocation.network_id === scope.networkId &&
        allocation.client_id === scope.clientId &&
        allocation.branch_id === scope.branchId &&
        allocation.unit_id === target.unitId &&
        allocation.operation_id === outcome.operationId &&
        !allocation.reverses_id &&
        minor(allocation.amount_minor) > 0n,
    );
    seen.add(allocation.recordID);
    covered += minor(allocation.amount_minor);
  }
  check(covered === minor(target.amountMinor));
  const [sale, visit, unit] = await Promise.all([
    read<RecordData>(
      `/v1/records/sales/${receiptSale!.recordID}?networkId=${scope.networkId}`,
    ),
    read<RecordData>(
      `/v1/records/visits/${scope.visitId}?networkId=${scope.networkId}`,
    ),
    read<RecordData>(
      `/v1/records/client_product_units/${target.unitId}?networkId=${scope.networkId}`,
    ),
  ]);
  checkVisit(scope, visit);
  check(
    sale.module === "sales" &&
      sale.recordID === receiptSale!.recordID &&
      sale.network_id === scope.networkId &&
      sale.visit_id === scope.visitId &&
      sale.client_id === scope.clientId &&
      sale.branch_id === scope.branchId &&
      sale.seller_id === request.sellerId &&
      (!request.sourceId || sale.source_id === request.sourceId) &&
      (!request.leadId || sale.lead_id === request.leadId) &&
      sale.operation_id === outcome.operationId &&
      sale.state === "posted" &&
      revision(sale.revision) &&
      sale.total_minor === receiptSale!.total_minor &&
      covered <= minor(sale.total_minor) &&
      visit.revision > scope.visitRevision &&
      unit.module === "client_product_units" &&
      unit.recordID === target.unitId &&
      unit.network_id === scope.networkId &&
      unit.client_product_id === target.productId &&
      unit.unit_kind === "money" &&
      revision(unit.revision) &&
      unit.revision > Number(target.expectedUnitRevision),
  );
  minor(unit.remaining_minor);
  return { operationId: outcome.operationId, sale, visit, unit };
}
export async function completeSafeOperation(
  operation: SafeOperation,
  outcome: ActionOutcome,
  io: {
    storage: Pick<Storage, "getItem" | "removeItem">;
    isCurrent: () => boolean;
    read?: typeof api;
  },
) {
  check(outcome.ok === true);
  if (operation.command === "WF-08")
    await confirmFreshSpend(operation, outcome, io.read);
  if (operation.command === "WF-11") {
    const items = operation.request.items as {
      refundLegs?: { kind: string; amountMinor: string }[];
    }[];
    const restored = items
      .flatMap((item) => item.refundLegs ?? [])
      .filter((leg) => leg.kind === "bonus")
      .reduce((total, leg) => total + minor(leg.amountMinor), 0n);
    if (restored > 0n) {
      const refund = outcome.result?.refund as RecordData | undefined;
      const { scope, request } = operation;
      check(id(refund?.recordID) && id(outcome.operationId));
      const read = io.read ?? api;
      const saved = await read<RecordData>(
        `/v1/records/refunds/${refund.recordID}?networkId=${scope.networkId}`,
      );
      check(
        saved.module === "refunds" &&
          saved.recordID === refund.recordID &&
          saved.network_id === scope.networkId &&
          saved.sale_id === request.saleId &&
          saved.client_id === scope.clientId &&
          saved.branch_id === scope.branchId &&
          saved.state === "posted" &&
          saved.operation_id === outcome.operationId &&
          minor(saved.bonus_restored_minor) === restored &&
          minor(refund.bonus_restored_minor) === restored,
      );
    }
  }
  if (!io.isCurrent()) return false;
  const saved = readOperation(io.storage, operation.scope);
  check(saved && canonical(saved) === canonical(operation));
  io.storage.removeItem(operationStorageKey(operation.scope));
  return true;
}
export function validateFunding(
  f: Funding,
  scope: VisitScope,
  sale: RecordData,
  dues: RecordData[],
) {
  check(
    f.saleId === sale.recordID &&
      f.saleRevision === sale.revision &&
      f.clientId === scope.clientId &&
      f.branchId === scope.branchId &&
      Array.isArray(f.choices) &&
      f.choices.length <= 1000 &&
      Array.isArray(f.dueRevisions) &&
      f.dueRevisions.length === dues.length,
  );
  const seen = new Set<string>();
  for (const d of f.dueRevisions) {
    check(
      dues.some(
        (row) => row.recordID === d.receivableId && row.revision === d.revision,
      ) && !seen.has(d.receivableId),
    );
    seen.add(d.receivableId);
  }
  seen.clear();
  for (const c of f.choices) {
    check(
      ["cash", "certificate", "bonus"].includes(c.kind) &&
        id(c.allocationId) &&
        dues.some(
          (d) =>
            d.recordID === c.receivableId && d.sale_item_id === c.saleItemId,
        ) &&
        minor(c.availableMinor) > 0n &&
        !seen.has(`${c.kind}:${c.allocationId}`),
    );
    seen.add(`${c.kind}:${c.allocationId}`);
  }
  for (const d of dues)
    for (const [kind, field] of [
      ["cash", "allocated_minor"],
      ["certificate", "certificate_covered_minor"],
      ["bonus", "bonus_covered_minor"],
    ] as const)
      check(
        f.choices
          .filter((c) => c.kind === kind && c.receivableId === d.recordID)
          .reduce((n, c) => n + minor(c.availableMinor), 0n) ===
          minor(String(d[field] ?? "0")),
      );
  return f;
}
function assertSafeWire(request: Record<string, unknown>) {
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (["code", "certificateCode", "rawCode", "privateBody"].includes(k))
        throw new Error("Приватный номер нельзя сохранять");
      walk(x);
    }
  };
  walk(request);
}
// Retry journal contains only the exact safe native wire; bearer code stays in component RAM.
export function saveOperation(
  storage: Pick<Storage, "setItem">,
  operation: SafeOperation,
) {
  assertSafeWire(operation.request);
  storage.setItem(
    operationStorageKey(operation.scope),
    JSON.stringify(operation),
  );
}
export const operationStorageKey = (s: VisitScope) =>
  `epilaniya:visit-certificate:v1:${s.actorId}:${s.networkId}:${s.branchId}:${s.clientId}:${s.visitId}`;
export function readOperation(
  storage: Pick<Storage, "getItem">,
  scope: VisitScope,
): SafeOperation | null {
  const raw = storage.getItem(operationStorageKey(scope));
  if (!raw) return null;
  const value = JSON.parse(raw) as SafeOperation;
  assertSafeWire(value.request);
  // Revision belongs to the original request; a newer readback may follow an unknown successful operation.
  check(
    value.scope &&
      sameScope(
        { ...scope, visitRevision: value.scope.visitRevision },
        value.scope,
      ) &&
      revision(value.scope.visitRevision) &&
      ["WF-08", "WF-09", "WF-11"].includes(value.command) &&
      ["preparation", "execution"].includes(value.phase) &&
      typeof value.key === "string" &&
      value.key.length >= 8 &&
      value.key.length <= 200 &&
      value.request?.networkId === scope.networkId &&
      value.request.branchId === scope.branchId,
  );
  if (value.command === "WF-08" || value.command === "WF-09") {
    const t = value.request.certificateTarget as Record<string, unknown>;
    check(
      value.request.clientId === scope.clientId &&
        value.request.visitId === scope.visitId &&
        t?.visitId === scope.visitId &&
        t.clientId === scope.clientId &&
        t.branchId === scope.branchId &&
        t.expectedVisitRevision === value.scope.visitRevision &&
        id(t.productId) &&
        id(t.unitId) &&
        revision(t.expectedProductRevision) &&
        revision(t.expectedUnitRevision) &&
        minor(t.amountMinor) > 0n &&
        (value.phase === "preparation"
          ? !value.request.certificateIntentId
          : /^[A-Za-z0-9_-]{32}$/.test(
              String(value.request.certificateIntentId),
            )),
    );
    if (value.command === "WF-08") {
      const items = value.request.items as FreshSaleItem[];
      check(
        value.request.expectedRevision === value.scope.visitRevision &&
          id(value.request.sellerId) &&
          (!value.request.sourceId || id(value.request.sourceId)) &&
          (!value.request.leadId || id(value.request.leadId)) &&
          !value.request.payment &&
          !t.allocations &&
          Array.isArray(items) &&
          items.length > 0 &&
          items.length <= 100 &&
          new Set(items.map((i) => i.visitItemId)).size === items.length,
      );
      for (const item of items) {
        check(
          id(item.visitItemId) &&
            (item.kind === "service"
              ? id(item.serviceId) && !item.retailItemId
              : item.kind === "retail" &&
                id(item.retailItemId) &&
                !item.serviceId) &&
            typeof item.quantity === "string" &&
            (item.discountBps === undefined ||
              typeof item.discountBps === "string"),
        );
        serviceAmount("0", item.quantity, item.discountBps ?? "0");
      }
    }
  }
  return value;
}
