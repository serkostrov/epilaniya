import { Temporal } from "@js-temporal/polyfill";
import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";

const PAGE_SIZE = 500;
const MAX_SCANS = 4;

export type DailyCash = {
  scope: string;
  date: string;
  receiptsMinor: string;
  refundsMinor: string;
  netMinor: string;
  cashNetMinor: string;
  noncashNetMinor: string;
  unclassifiedNetMinor: string;
  payingClients: number;
};

export type DailySales = {
  scope: string;
  soldMinor: string;
  serviceMinor: string;
  retailMinor: string;
  packageMinor: string;
  certificateMinor: string;
  discountMinor: string;
};

export function branchDay(date: string, timeZone: string) {
  const start = Temporal.PlainDate.from(date).toZonedDateTime(timeZone);
  return {
    from: start.toInstant().toString(),
    to: start.add({ days: 1 }).toInstant().toString(),
  };
}

async function readAll(
  path: string,
  fetchPage: (path: string) => Promise<CursorRecordPage>,
) {
  const records: RecordData[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await fetchPage(
      cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path,
    );
    if (
      !Array.isArray(page.records) ||
      page.records.length > PAGE_SIZE ||
      typeof page.hasMore !== "boolean" ||
      (page.hasMore &&
        (page.records.length !== PAGE_SIZE || !page.nextCursor)) ||
      (!page.hasMore && page.nextCursor !== null)
    )
      throw new Error("Сервер вернул некорректную страницу денежных операций");
    for (const record of page.records) {
      if (!record.recordID || seenIds.has(record.recordID))
        throw new Error("Список денежных операций изменился во время загрузки");
      seenIds.add(record.recordID);
      records.push(record);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (seenCursors.has(cursor))
        throw new Error("Сервер повторил страницу денежных операций");
      seenCursors.add(cursor);
    }
  } while (cursor);
  return records;
}

const fingerprint = (records: RecordData[]) =>
  records.map((record) => `${record.recordID}:${record.revision}`).join("|");

export async function loadDailyCash(
  scope: string,
  fetchPage: (path: string) => Promise<CursorRecordPage> = (path) =>
    api<CursorRecordPage>(path),
): Promise<DailyCash> {
  const parsed: unknown = JSON.parse(scope);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    parsed.some((part) => typeof part !== "string" || !part)
  )
    throw new Error("Некорректная область дневного отчёта");
  const [, networkId, branchId, date, timeZone] = parsed as string[];
  const { from, to } = branchDay(date, timeZone);
  const movementsPath = recordPath("money_movements", networkId, {
    "filter.cash_branch_id": branchId,
    "filter.state": "posted",
    "from.occurred_at": from,
    "to.occurred_at": to,
    pagination: "cursor",
    sort: "recordID",
    limit: PAGE_SIZE,
  });
  const accountsPath = recordPath("cash_accounts", networkId, {
    "filter.branch_id": branchId,
    pagination: "cursor",
    sort: "recordID",
    limit: PAGE_SIZE,
  });
  const accounts = await readAll(accountsPath, fetchPage);
  const accountKinds = new Map(
    accounts
      .filter(
        (record) =>
          String(record.network_id) === networkId &&
          String(record.branch_id) === branchId,
      )
      .map((record) => [record.recordID, String(record.kind)]),
  );
  let previous: string | undefined;
  let movements: RecordData[] | undefined;
  for (let scan = 0; scan < MAX_SCANS; scan++) {
    const current = await readAll(movementsPath, fetchPage);
    for (const record of current) {
      const occurred = Date.parse(String(record.occurred_at));
      if (
        String(record.network_id) !== networkId ||
        String(record.cash_branch_id) !== branchId ||
        record.state !== "posted" ||
        !Number.isFinite(occurred) ||
        occurred < Date.parse(from) ||
        occurred >= Date.parse(to) ||
        !/^\d+$/.test(String(record.amount_minor)) ||
        !accountKinds.has(String(record.cash_account_id))
      )
        throw new Error(
          "Сервер вернул денежную операцию вне выбранного дня или филиала",
        );
    }
    const next = fingerprint(current);
    if (previous === next) {
      movements = current;
      break;
    }
    previous = next;
  }
  if (!movements)
    throw new Error(
      "Денежные операции меняются во время загрузки. Повторите запрос.",
    );

  let receipts = 0n;
  let refunds = 0n;
  let cashNet = 0n;
  let noncashNet = 0n;
  let unclassifiedNet = 0n;
  const clients = new Set<string>();
  for (const record of movements) {
    if (record.kind !== "receipt" && record.kind !== "refund") continue;
    const amount = BigInt(String(record.amount_minor));
    const signed = record.kind === "receipt" ? amount : -amount;
    if (record.kind === "receipt") {
      receipts += amount;
      if (record.client_id) clients.add(String(record.client_id));
    } else refunds += amount;
    const kind = accountKinds.get(String(record.cash_account_id));
    if (kind === "cash") cashNet += signed;
    else if (kind === "acquiring" || kind === "bank") noncashNet += signed;
    else unclassifiedNet += signed;
  }
  return {
    scope,
    date,
    receiptsMinor: receipts.toString(),
    refundsMinor: refunds.toString(),
    netMinor: (receipts - refunds).toString(),
    cashNetMinor: cashNet.toString(),
    noncashNetMinor: noncashNet.toString(),
    unclassifiedNetMinor: unclassifiedNet.toString(),
    payingClients: clients.size,
  };
}

export async function loadDailySales(
  scope: string,
  fetchPage: (path: string) => Promise<CursorRecordPage> = (path) =>
    api<CursorRecordPage>(path),
): Promise<DailySales> {
  const parsed: unknown = JSON.parse(scope);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    parsed.some((part) => typeof part !== "string" || !part)
  )
    throw new Error("Некорректная область продаж");
  const [, networkId, branchId, date, timeZone] = parsed as string[];
  const { from, to } = branchDay(date, timeZone);
  const salesPath = recordPath("sales", networkId, {
    "filter.branch_id": branchId,
    "filter.state": "posted",
    "from.sold_at": from,
    "to.sold_at": to,
    pagination: "cursor",
    sort: "recordID",
    limit: PAGE_SIZE,
  });
  let previous: string | undefined;
  let sales: RecordData[] | undefined;
  for (let scan = 0; scan < MAX_SCANS; scan++) {
    const current = await readAll(salesPath, fetchPage);
    for (const sale of current) {
      const sold = Date.parse(String(sale.sold_at));
      if (
        String(sale.network_id) !== networkId ||
        String(sale.branch_id) !== branchId ||
        sale.state !== "posted" ||
        !Number.isFinite(sold) ||
        sold < Date.parse(from) ||
        sold >= Date.parse(to) ||
        !/^\d+$/.test(String(sale.total_minor))
      )
        throw new Error("Сервер вернул продажу вне выбранного дня или филиала");
    }
    const next = fingerprint(current);
    if (previous === next) {
      sales = current;
      break;
    }
    previous = next;
  }
  if (!sales)
    throw new Error("Продажи меняются во время загрузки. Повторите запрос.");

  const totals = {
    service: 0n,
    retail: 0n,
    package: 0n,
    certificate: 0n,
  };
  let sold = 0n;
  let discount = 0n;
  // One sale has at most 100 immutable lines. Limit concurrent reads on busy days.
  for (let index = 0; index < sales.length; index += 8) {
    const batch = sales.slice(index, index + 8);
    const itemsBySale = await Promise.all(
      batch.map((sale) =>
        readAll(
          recordPath("sale_items", networkId, {
            "filter.sale_id": sale.recordID,
            pagination: "cursor",
            sort: "recordID",
            limit: PAGE_SIZE,
          }),
          fetchPage,
        ),
      ),
    );
    for (const [batchIndex, sale] of batch.entries()) {
      const items = itemsBySale[batchIndex];
      let lineTotal = 0n;
      for (const item of items) {
        if (
          String(item.network_id) !== networkId ||
          String(item.sale_id) !== sale.recordID ||
          !["service", "retail", "package", "certificate"].includes(
            String(item.kind),
          ) ||
          !/^\d+$/.test(String(item.final_amount_minor)) ||
          !/^\d+$/.test(String(item.discount_minor))
        )
          throw new Error("Сервер вернул некорректную позицию продажи");
        const amount = BigInt(String(item.final_amount_minor));
        totals[item.kind as keyof typeof totals] += amount;
        discount += BigInt(String(item.discount_minor));
        lineTotal += amount;
      }
      if (lineTotal !== BigInt(String(sale.total_minor)))
        throw new Error("Сумма продажи не совпала с её позициями");
      sold += lineTotal;
    }
  }
  return {
    scope,
    soldMinor: sold.toString(),
    serviceMinor: totals.service.toString(),
    retailMinor: totals.retail.toString(),
    packageMinor: totals.package.toString(),
    certificateMinor: totals.certificate.toString(),
    discountMinor: discount.toString(),
  };
}
