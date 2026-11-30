"use client";
import type { ReactNode } from "react";
import useSWR from "swr";
import { sumVisitAmounts } from "./visit-composition-price";
import { api, recordPath } from "@/lib/api";
import {
  displayQuantity,
  canReadPackagesModule,
} from "@/features/pages/client-packages-model";
import { money } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import {
  loadVisitPaymentContext,
  type ServiceCompletionLine,
} from "@/features/finance/visit-payment-context";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { RecordValue } from "@/features/records/record-value";
import { visitReferenceId } from "@/features/calendar/calendar-visit-model";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export async function loadVisitItems(
  networkId: string,
  visitId: string,
  read: (path: string) => Promise<CursorRecordPage> = api,
) {
  const records: RecordData[] = [],
    ids = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = validateCursorRecordPage(
      await read(
        recordPath("visit_items", networkId, {
          "filter.visit_id": visitId,
          pagination: "cursor",
          limit: 100,
          sort: "line_number",
          direction: "asc",
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (
        record.module !== "visit_items" ||
        record.network_id !== networkId ||
        record.visit_id !== visitId ||
        !visitReferenceId(record.recordID) ||
        ids.has(record.recordID)
      )
        throw new Error("Не удалось подтвердить состав услуг записи");
      ids.add(record.recordID);
      records.push(record);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Error("Не удалось загрузить услуги полностью");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return records;
}

export function VisitItemsTable({
  items,
  renderName,
  renderPackage,
}: {
  items: RecordData[];
  renderName?: (item: RecordData) => ReactNode;
  renderPackage?: (item: RecordData) => ReactNode;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Услуга</TableHead>
          <TableHead>Количество</TableHead>
          <TableHead>Цена</TableHead>
          <TableHead>Сумма</TableHead>
          <TableHead>Минуты</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.recordID}>
            <TableCell>
              {renderName
                ? renderName(item)
                : String(item.name_snapshot ?? "—")}
              {renderPackage ? renderPackage(item) : null}
            </TableCell>
            <TableCell>
              {item.quantity == null
                ? "—"
                : String(item.quantity).replace(".", ",")}
            </TableCell>
            <TableCell className="tabular-nums whitespace-nowrap">
              {money(item.base_unit_price_minor)}
            </TableCell>
            <TableCell className="tabular-nums whitespace-nowrap">
              {money(item.final_amount_minor)}
            </TableCell>
            <TableCell>
              {item.duration_minutes == null
                ? "—"
                : String(item.duration_minutes)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
export function VisitItemsCards({
  items,
  renderName,
  renderPackage,
}: {
  items: RecordData[];
  renderName?: (item: RecordData) => ReactNode;
  renderPackage?: (item: RecordData) => ReactNode;
}) {
  return (
    <ul className="divide-y rounded-xl border">
      {items.map((item) => (
        <li key={item.recordID} className="flex flex-col gap-3 p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 break-words font-medium">
              {renderName
                ? renderName(item)
                : String(item.name_snapshot ?? "—")}
            </div>
            <span
              className="shrink-0 whitespace-nowrap font-medium tabular-nums"
              aria-label="Сумма"
            >
              {money(item.final_amount_minor)}
            </span>
          </div>
          <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
            <div>
              <dt className="text-muted-foreground">Количество</dt>
              <dd className="mt-1 tabular-nums">
                {item.quantity == null
                  ? "—"
                  : String(item.quantity).replace(".", ",")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Цена</dt>
              <dd className="mt-1 whitespace-nowrap tabular-nums">
                {money(item.base_unit_price_minor)}
              </dd>
            </div>
            {!item.retail_item_id ? (
              <div>
                <dt className="text-muted-foreground">Длительность</dt>
                <dd className="mt-1 tabular-nums">
                  {item.duration_minutes == null
                    ? "—"
                    : `${item.duration_minutes} мин`}
                </dd>
              </div>
            ) : null}
          </dl>
          {renderPackage ? renderPackage(item) : null}
        </li>
      ))}
    </ul>
  );
}

export function useVisitItems(
  record: RecordData,
  itemsRevision = record.revision,
) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("visit_items");
  return useSWR(
    canRead && record.network_id === networkId
      ? [
          "visit-items",
          identity.userId,
          networkId,
          branchId,
          record.branch_id,
          record.recordID,
          itemsRevision,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () => loadVisitItems(networkId, record.recordID),
    { keepPreviousData: false },
  );
}

export function VisitTotal({ total }: { total?: string }) {
  return (
    <div
      className="flex items-center justify-between gap-3 rounded-lg border bg-background px-3 py-2"
      aria-live="polite"
    >
      <span className="font-medium">Итого</span>
      <strong className="tabular-nums">{money(total)}</strong>
    </div>
  );
}

export function VisitItems({
  record,
  presentation = "table",
  group = "all",
  itemsRevision,
  heading,
  showTotal,
}: {
  record: RecordData;
  presentation?: "table" | "cards";
  group?: "all" | "services" | "retail";
  itemsRevision?: number;
  heading?: string;
  showTotal?: boolean;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("visit_items");
  const rows = useVisitItems(record, itemsRevision);
  const completion = useSWR(
    group !== "retail" &&
      schema.permissions.actions.includes("WF-06") &&
      record.network_id === networkId
      ? [
          "visit-payment-context",
          identity.userId,
          networkId,
          branchId,
          record.recordID,
          record.revision,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () => loadVisitPaymentContext(record, networkId, identity.userId),
    { keepPreviousData: true },
  );
  const Items = presentation === "cards" ? VisitItemsCards : VisitItemsTable;
  const shown = (rows.data ?? []).filter(
    (row) =>
      group === "all" ||
      (group === "retail" ? row.retail_item_id : !row.retail_item_id),
  );
  const retail = group === "retail";
  return (
    <section className="flex flex-col gap-3">
      {heading ? (
        <h3 className="font-semibold">{heading}</h3>
      ) : retail ? null : (
        <h3 className="font-semibold">Услуги</h3>
      )}
      {!canRead ? (
        <p className="text-muted-foreground">Состав записи недоступен</p>
      ) : rows.error ? (
        <ErrorState
          error={rows.error.message}
          onRetry={() => void rows.mutate()}
        />
      ) : !rows.data ? (
        <LoadingState />
      ) : !shown.length ? (
        <p className="text-muted-foreground">
          {retail ? "Товары не добавлены" : "Услуги не указаны"}
        </p>
      ) : (
        <Items
          items={shown}
          renderPackage={
            retail
              ? undefined
              : (item) => {
                  const payment = completion.data;
                  const line =
                    payment?.visitId === record.recordID &&
                    payment.clientId === record.client_id &&
                    payment.networkId === networkId &&
                    payment.branchId === record.branch_id &&
                    payment.actorId === identity.userId
                      ? payment.serviceCompletion?.lines.find(
                          (row) =>
                            row.visitItemId === item.recordID &&
                            row.serviceId === item.service_id,
                        )
                      : undefined;
                  return (
                    <div className="flex flex-col gap-1 text-sm">
                      {line ? <VisitServiceLineState line={line} /> : null}
                      {visitReferenceId(item.client_product_unit_id) ? (
                        <VisitItemPackage
                          record={record}
                          unitId={String(item.client_product_unit_id)}
                        />
                      ) : null}
                    </div>
                  );
                }
          }
          renderName={(item) => {
            const service = visitReferenceId(item.service_id),
              retail = visitReferenceId(item.retail_item_id);
            return service || retail ? (
              <RecordValue
                field={{
                  name: service ? "service_id" : "retail_item_id",
                  label: "Услуга",
                  logical_type: "S",
                  reference: service ? "services" : "retail_items",
                }}
                value={service ?? retail}
              />
            ) : (
              String(item.name_snapshot ?? "—")
            );
          }}
        />
      )}
      {showTotal && rows.data && !rows.error ? (
        <VisitTotal
          total={sumVisitAmounts(shown.map((row) => row.final_amount_minor))}
        />
      ) : null}
    </section>
  );
}

export function VisitServiceLineState({
  line,
}: {
  line: ServiceCompletionLine;
}) {
  return (
    <span>
      {line.kind === "procedure"
        ? "Абонемент"
        : line.kind === "sale"
          ? "Продажа"
          : line.kind === "certificate"
            ? "Сертификат"
            : "Требуется продажа"}{" "}
      ·{" "}
      {line.state === "delivered"
        ? "Оказана"
        : line.state === "requires_review"
          ? "Требует проверки"
          : "Не оказана"}
    </span>
  );
}

function VisitItemPackage({
  record,
  unitId,
}: {
  record: RecordData;
  unitId: string;
}) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const clientId = visitReferenceId(record.client_id);
  const canRead =
    canReadPackagesModule(schema, "client_product_units") &&
    canReadPackagesModule(schema, "client_products");
  const validVisitScope =
    record.module === "visits" &&
    record.network_id === networkId &&
    branches.some((branch) => branch.recordID === record.branch_id) &&
    (!branchId || record.branch_id === branchId);
  const enabled = canRead && Boolean(clientId) && validVisitScope;
  const result = useSWR(
    enabled
      ? [
          "visit-item-package",
          identity.userId,
          networkId,
          branchId,
          record.branch_id,
          record.recordID,
          clientId,
          unitId,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    async () => {
      const unit = await api<RecordData>(
        `/v1/records/client_product_units/${unitId}?networkId=${networkId}`,
      );
      const productId = visitReferenceId(unit.client_product_id);
      if (
        unit.module !== "client_product_units" ||
        unit.recordID !== unitId ||
        unit.network_id !== networkId ||
        !productId
      )
        throw new Error("Не удалось подтвердить остаток абонемента");
      const product = await api<RecordData>(
        `/v1/records/client_products/${productId}?networkId=${networkId}`,
      );
      if (
        product.module !== "client_products" ||
        product.recordID !== productId ||
        product.network_id !== networkId ||
        product.client_id !== clientId
      )
        throw new Error("Не удалось подтвердить абонемент клиента");
      const quantity =
        unit.unit_kind === "procedure"
          ? displayQuantity(unit.remaining_quantity)
          : undefined;
      const minor =
        unit.unit_kind === "money" &&
        /^\d+$/.test(String(unit.remaining_minor ?? ""))
          ? String(unit.remaining_minor)
          : undefined;
      return { product, quantity, minor };
    },
    { keepPreviousData: false },
  );
  return (
    <dl className="mt-2 flex min-w-0 flex-col gap-1 text-sm">
      <dt className="text-muted-foreground">Абонемент / остаток</dt>
      <dd className="min-w-0 wrap-anywhere">
        {!enabled ? (
          "Недоступно"
        ) : result.error ? (
          <ErrorState
            error={result.error.message}
            onRetry={() => void result.mutate()}
          />
        ) : !result.data ? (
          "Загружаем…"
        ) : (
          <>
            <RecordValue
              field={{
                name: "name_snapshot",
                label: "Абонемент",
                logical_type: "S",
              }}
              value={result.data.product.name_snapshot || "Абонемент"}
            />
            <span className="tabular-nums">
              {" "}
              ·{" "}
              {result.data.minor !== undefined
                ? money(result.data.minor)
                : result.data.quantity !== undefined
                  ? `${result.data.quantity} процедур`
                  : "остаток не указан"}
            </span>
          </>
        )}
      </dd>
    </dl>
  );
}
