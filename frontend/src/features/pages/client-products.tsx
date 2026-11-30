"use client";

import { useCallback, useState } from "react";
import dynamic from "next/dynamic";
import useSWR from "swr";
import useSWRInfinite from "swr/infinite";
import { api, recordPath } from "@/lib/api";
import type {
  CursorRecordPage,
  ModuleDefinition,
  RecordData,
} from "@/lib/types";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordLabels, RecordValue } from "@/features/records/record-value";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  validateCursorRecordPage,
  type CursorPageKey,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

function readable(
  module: string,
  modules: ModuleDefinition[],
  permissions: string[] | undefined,
) {
  return (
    modules.some((item) => item.handle === module) &&
    (!permissions || permissions.includes(module))
  );
}

async function relatedRecords(
  module: string,
  networkId: string,
  field: string,
  parentId: string,
  sort?: string,
) {
  const records: RecordData[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await api<CursorRecordPage>(
        recordPath(module, networkId, {
          [`filter.${field}`]: parentId,
          ...(sort ? { sort, direction: "desc" } : {}),
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (
        record.module !== module ||
        record.network_id !== networkId ||
        record[field] !== parentId ||
        ids.has(record.recordID)
      )
        throw new Error("Список изменился во время загрузки. Обновите его.");
      ids.add(record.recordID);
      records.push(record);
    }
    if (records.length > 5000)
      throw new Error(
        "Слишком много операций для карточки. Откройте раздел продаж.",
      );
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("Не удалось полностью прочитать данные продукта.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function DataFields({
  record,
  module,
  names,
}: {
  record: RecordData;
  module: ModuleDefinition | undefined;
  names: string[];
}) {
  const fields = names
    .map((name) => module?.fields.find((field) => field.name === name))
    .filter(
      (field): field is NonNullable<typeof field> =>
        field !== undefined &&
        record[field.name] !== undefined &&
        record[field.name] !== null &&
        record[field.name] !== "" &&
        (!Array.isArray(record[field.name]) ||
          (record[field.name] as unknown[]).length > 0),
    );
  return (
    <RecordLabels records={[record]} fields={fields}>
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {fields.map((field) => (
          <div key={field.name} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{field.label}</dt>
            <dd className="mt-1 wrap-anywhere text-sm">
              <RecordValue field={field} value={record[field.name]} />
            </dd>
          </div>
        ))}
      </dl>
    </RecordLabels>
  );
}

function ProductMovements({ unit }: { unit: RecordData }) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const module = schema.modules.find(
    (item) => item.handle === "product_movements",
  );
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    unit.recordID,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const movements = useSWR<RecordData[]>(
    readable(
      "product_movements",
      schema.modules,
      schema.permissions.readableModules,
    )
      ? ["client-product-movements", scope]
      : null,
    () =>
      relatedRecords(
        "product_movements",
        networkId,
        "unit_id",
        unit.recordID,
        "occurred_at",
      ),
  );
  if (movements.error)
    return (
      <ErrorState
        error={movements.error.message}
        onRetry={() => void movements.mutate()}
      />
    );
  if (!movements.data) return <LoadingState />;
  if (!movements.data.length)
    return <p className="text-sm text-muted-foreground">Движений нет</p>;
  return (
    <div className="flex flex-col gap-2">
      {movements.data.map((movement) => (
        <div key={movement.recordID} className="rounded-lg border p-3">
          <DataFields
            record={movement}
            module={module}
            names={["kind", "quantity", "amount_minor", "occurred_at"]}
          />
        </div>
      ))}
    </div>
  );
}

function ProductUnit({ unit }: { unit: RecordData }) {
  const { schema } = useWorkspace();
  const [history, setHistory] = useState(false);
  const module = schema.modules.find(
    (item) => item.handle === "client_product_units",
  );
  const canReadHistory = readable(
    "product_movements",
    schema.modules,
    schema.permissions.readableModules,
  );
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>
          {unit.unit_kind === "money" ? "Номинал" : "Процедуры"}
        </CardTitle>
        {canReadHistory ? (
          <CardAction>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setHistory((value) => !value)}
            >
              {history ? "Скрыть историю" : "История"}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <DataFields
          record={unit}
          module={module}
          names={
            unit.unit_kind === "money"
              ? ["service_id", "issued_minor", "remaining_minor"]
              : ["service_id", "issued_quantity", "remaining_quantity"]
          }
        />
        {history ? <ProductMovements unit={unit} /> : null}
      </CardContent>
    </Card>
  );
}

function ProductUnits({ product }: { product: RecordData }) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    product.recordID,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const units = useSWR<RecordData[]>(["client-product-units", scope], () =>
    relatedRecords(
      "client_product_units",
      networkId,
      "client_product_id",
      product.recordID,
    ),
  );
  if (units.error)
    return (
      <ErrorState
        error={units.error.message}
        onRetry={() => void units.mutate()}
      />
    );
  if (!units.data) return <LoadingState />;
  if (!units.data.length)
    return <p className="text-sm text-muted-foreground">Остатков нет</p>;
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {units.data.map((unit) => (
        <ProductUnit key={unit.recordID} unit={unit} />
      ))}
    </div>
  );
}

function ProductCard({
  product,
  onUpdated,
}: {
  product: RecordData;
  onUpdated: () => void;
}) {
  const { schema } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const module = schema.modules.find(
    (item) => item.handle === "client_products",
  );
  const canReadUnits = readable(
    "client_product_units",
    schema.modules,
    schema.permissions.readableModules,
  );
  const canEdit = schema.permissions.actions.includes("WF-10");
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="min-w-0 wrap-anywhere">
            {String(product.name_snapshot ?? product.code ?? "Продукт")}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <DataFields
            record={product}
            module={module}
            names={[
              "code",
              "kind",
              "state",
              "issued_at",
              "expires_at",
              "allowed_branch_ids",
            ]}
          />
          <div className="flex flex-wrap gap-2">
            {canReadUnits ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? "Скрыть остатки" : "Остатки и история"}
              </Button>
            ) : null}
            {canEdit ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setEditing(true)}
              >
                Срок и списания
              </Button>
            ) : null}
          </div>
          {expanded ? <ProductUnits product={product} /> : null}
        </CardContent>
      </Card>
      {editing ? (
        <CommandDialog
          code="WF-10"
          open
          onOpenChange={setEditing}
          initial={{ productId: product.recordID }}
          onSuccess={onUpdated}
        />
      ) : null}
    </>
  );
}

export function ClientProductsPanel({
  clientId,
  onUpdated,
}: {
  clientId: string;
  onUpdated: () => void;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead = readable(
    "client_products",
    schema.modules,
    schema.permissions.readableModules,
  );
  const basePath = recordPath("client_products", networkId, {
    "filter.client_id": clientId,
    sort: "issued_at",
    direction: "desc",
    pagination: "cursor",
    limit: 25,
  });
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    clientId,
    basePath,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const getPageKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead ? cursorRecordPageKey(scope, basePath, index, previous) : null,
    [canRead, scope, basePath],
  );
  const pages = useSWRInfinite<ScopedCursorPage>(
    getPageKey,
    async ([, pageScope, path]: CursorPageKey) => ({
      ...validateCursorRecordPage(await api<CursorRecordPage>(path), 25),
      scope: pageScope,
    }),
  );
  const collected = collectCursorRecords(pages.data, scope);
  const invalid = collected.records.some(
    (record) =>
      record.module !== "client_products" ||
      record.network_id !== networkId ||
      record.client_id !== clientId,
  );
  if (!canRead) return null;
  if (pages.error && !collected.records.length)
    return (
      <ErrorState
        error={pages.error.message}
        onRetry={() => void pages.mutate()}
      />
    );
  if (!pages.data) return <LoadingState />;
  if (invalid || collected.unstable)
    return (
      <ErrorState
        error="Список изменился во время загрузки. Обновите его."
        onRetry={() => void pages.mutate()}
      />
    );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {collected.records.length ? (
        collected.records.map((product) => (
          <ProductCard
            key={product.recordID}
            product={product}
            onUpdated={() => {
              void pages.mutate();
              onUpdated();
            }}
          />
        ))
      ) : (
        <p className="text-sm text-muted-foreground">
          Абонементов и сертификатов нет
        </p>
      )}
      {pages.error ? (
        <ErrorState
          error={pages.error.message}
          onRetry={() => void pages.mutate()}
        />
      ) : null}
      {collected.hasMore ? (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          disabled={pages.isValidating}
          onClick={() => void pages.setSize((size) => size + 1)}
        >
          {pages.isValidating ? "Загружаем…" : "Показать ещё"}
        </Button>
      ) : null}
    </div>
  );
}
