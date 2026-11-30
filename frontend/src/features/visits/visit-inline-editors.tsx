"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { BookingClientFields } from "@/features/commands/booking-client-fields";
import type { Draft } from "@/features/commands/schema-model";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { JsonSchema, RecordData } from "@/lib/types";
import { BookingClientSummary } from "./visit-client-summary";
import { VisitCompositionTabs } from "./visit-composition-tabs";
import { VisitItems, VisitTotal, useVisitItems } from "./visit-items";
import { sumVisitAmounts } from "./visit-composition-price";
import {
  retailDraft,
  retailDraftTotal,
  useVisitRetailCatalog,
  VisitRetailPicker,
  VisitSelectedRetail,
} from "./visit-retail-selection";
import { useVisitInlineCommand } from "./use-visit-inline-command";

type Props = {
  record: RecordData;
  schema: JsonSchema;
  onClose: () => void;
  onPending: (pending: boolean) => void;
  onSaved: (record: RecordData) => void;
};

function InlineSave({
  pending,
  unknown,
  disabled,
  stale,
  onSave,
  onClose,
}: {
  pending: boolean;
  unknown: boolean;
  disabled?: boolean;
  stale: boolean;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <>
      {stale && !unknown ? (
        <p role="alert" className="text-sm text-destructive">
          Запись уже изменили. Откройте редактирование заново.
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={pending || unknown}
          onClick={onClose}
        >
          Отмена
        </Button>
        <Button
          type="button"
          disabled={pending || (!unknown && (disabled || stale))}
          onClick={onSave}
        >
          {pending
            ? "Сохраняем…"
            : unknown
              ? "Повторить сохранение"
              : "Сохранить"}
        </Button>
      </div>
    </>
  );
}

export function VisitInlineClient({
  record,
  schema,
  onClose,
  onPending,
  onSaved,
  initialClientId,
}: Props & { initialClientId?: string }) {
  const { identity, networkId } = useWorkspace();
  const [baseline] = useState(record);
  const [query, setQuery] = useState<Draft>({});
  const [chosen, setChosen] = useState(initialClientId ?? "");
  const edit = useVisitInlineCommand({
    userId: identity.userId,
    networkId,
    record: baseline,
    mode: "change_client",
    schema,
    onSaved,
  });
  useEffect(() => onPending(edit.pending), [edit.pending, onPending]);
  const clientId = edit.unknown
    ? String(edit.intent?.request.clientId ?? "")
    : chosen;
  return (
    <section
      aria-label="Сменить клиента"
      className="flex min-w-0 flex-col gap-4"
    >
      {clientId ? (
        <>
          <BookingClientSummary
            clientId={clientId}
            branchId={String(record.branch_id)}
          />
          {!edit.unknown ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setChosen("");
                setQuery({});
              }}
            >
              Вернуться к поиску
            </Button>
          ) : null}
        </>
      ) : (
        <BookingClientFields
          value={query}
          onChange={setQuery}
          branchId={String(record.branch_id)}
          contextKey={`visit:${record.recordID}:${baseline.revision}`}
          disabled={edit.pending || edit.unavailable}
          onSelectExistingClient={(client) => {
            if (client && client.recordID !== record.client_id)
              setChosen(client.recordID);
          }}
        />
      )}
      {edit.error ? (
        <p role="alert" className="text-sm text-destructive">
          {edit.error}
        </p>
      ) : null}
      <InlineSave
        {...edit}
        stale={record.revision !== baseline.revision}
        disabled={!clientId || edit.unavailable}
        onClose={onClose}
        onSave={() => void edit.save({ clientId })}
      />
    </section>
  );
}

export function VisitInlineRetail({
  record,
  schema,
  onClose,
  onPending,
  onSaved,
  tabs,
  itemsRevision,
  disabled: externalDisabled,
  onDirtyChange,
}: Props & {
  tabs: Pick<
    ComponentProps<typeof VisitCompositionTabs>,
    "value" | "onValueChange" | "locked"
  >;
  itemsRevision: number;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { identity, networkId } = useWorkspace();
  const rows = useVisitItems(record, itemsRevision);
  const catalog = useVisitRetailCatalog(String(record.branch_id), true);
  const [draftRevision, setDraftRevision] = useState<number>();
  const [draft, setDraft] = useState<Draft[]>();
  const edit = useVisitInlineCommand({
    userId: identity.userId,
    networkId,
    record,
    mode: "edit_retail",
    schema,
    onSaved: (fresh) => {
      setDraft(undefined);
      setDraftRevision(undefined);
      onSaved(fresh);
    },
  });
  useEffect(() => onPending(edit.pending), [edit.pending, onPending]);
  const dirty = Boolean(draft) || edit.unknown || edit.pending;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const items = edit.unknown
    ? (edit.intent?.request.retailItems as Draft[])
    : (draft ?? retailDraft(rows.data ?? []));
  const disabled =
    externalDisabled ||
    edit.pending ||
    edit.unknown ||
    edit.unavailable ||
    !rows.data ||
    Boolean(rows.error);
  const serviceTotal =
    rows.data &&
    sumVisitAmounts(
      rows.data
        .filter((row) => !row.retail_item_id)
        .map((row) => row.final_amount_minor),
    );
  const total = sumVisitAmounts([
    serviceTotal,
    retailDraftTotal(items, catalog.data, rows.data),
  ]);
  const controls = {
    items,
    catalog: catalog.data,
    baseline: rows.data,
    disabled,
    onChange: (next: Draft[]) => {
      setDraftRevision(draftRevision ?? record.revision);
      setDraft(next);
    },
  };
  return (
    <section aria-label="Товары записи" className="flex min-w-0 flex-col gap-4">
      <VisitItems
        record={record}
        presentation="cards"
        group="services"
        itemsRevision={itemsRevision}
        heading="Выбранные услуги"
      />
      <VisitSelectedRetail {...controls} />
      <VisitTotal total={total} />
      <VisitCompositionTabs
        {...tabs}
        services={null}
        retail={
          <VisitRetailPicker
            {...controls}
            error={catalog.error ? "Не удалось загрузить товары" : undefined}
          />
        }
      />
      {edit.error ? (
        <p role="alert" className="text-sm text-destructive">
          {edit.error}
        </p>
      ) : null}
      {dirty ? (
        <InlineSave
          {...edit}
          stale={
            draftRevision !== undefined && record.revision !== draftRevision
          }
          disabled={disabled || !draft || total === undefined}
          onClose={() => {
            setDraft(undefined);
            setDraftRevision(undefined);
            onClose();
          }}
          onSave={() => void edit.save({ retailItems: items })}
        />
      ) : null}
    </section>
  );
}
