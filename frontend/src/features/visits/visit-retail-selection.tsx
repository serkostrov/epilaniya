"use client";

import useSWR from "swr";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ReferencePicker } from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { loadBookingRecords } from "@/features/commands/booking-services-loader";
import type { Draft } from "@/features/commands/schema-model";
import { money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  sumVisitAmounts,
  visitDraftLineAmount,
} from "./visit-composition-price";

export function useVisitRetailCatalog(branchId: string, enabled: boolean) {
  const { identity, networkId, schema } = useWorkspace();
  return useSWR(
    enabled && branchId
      ? [
          "visit-retail-catalog",
          identity.userId,
          networkId,
          branchId,
          schema.actor,
          schema.permissions,
        ]
      : null,
    async () =>
      (
        await loadBookingRecords({
          networkId,
          module: "retail_items",
          filters: { "filter.active": "true" },
        })
      ).filter(
        (row) =>
          !Array.isArray(row.branch_ids) ||
          !row.branch_ids.length ||
          row.branch_ids.includes(branchId),
      ),
    { keepPreviousData: false },
  );
}

export function retailDraft(rows: RecordData[]): Draft[] {
  return rows
    .filter((row) => row.retail_item_id)
    .map((row) => ({
      retailItemId: row.retail_item_id,
      quantity: String(row.quantity ?? "1"),
      ...(row.discount_bps == null
        ? {}
        : { discountBps: String(row.discount_bps) }),
    }));
}

export function retailDraftTotal(
  items: Draft[],
  catalog?: RecordData[],
  baseline: RecordData[] = [],
) {
  return sumVisitAmounts(
    items.map((item) => {
      const product = catalog?.find(
        (row) => row.recordID === item.retailItemId,
      );
      const saved = baseline.find(
        (row) => row.retail_item_id === item.retailItemId,
      );
      return visitDraftLineAmount(
        product?.price_minor ?? saved?.base_unit_price_minor,
        item.quantity,
        item.discountBps ?? "0",
      );
    }),
  );
}

type SelectionProps = {
  items: Draft[];
  catalog?: RecordData[];
  baseline?: RecordData[];
  disabled?: boolean;
  onChange: (items: Draft[]) => void;
};

export function VisitSelectedRetail({
  items,
  catalog,
  baseline,
  disabled,
  onChange,
}: SelectionProps) {
  if (!items.length) return null;
  return (
    <section
      aria-label="Выбранные товары"
      className="flex min-w-0 flex-col gap-2"
    >
      <h3 className="font-medium">Выбранные товары</h3>
      <ul className="flex flex-col gap-2">
        {items.map((item, index) => {
          const product = catalog?.find(
            (row) => row.recordID === item.retailItemId,
          );
          const saved = baseline?.find(
            (row) => row.retail_item_id === item.retailItemId,
          );
          const name = String(product?.name ?? saved?.name_snapshot ?? "Товар");
          const amount = visitDraftLineAmount(
            product?.price_minor ?? saved?.base_unit_price_minor,
            item.quantity,
            item.discountBps ?? "0",
          );
          return (
            <li
              key={`${item.retailItemId}:${index}`}
              className="flex flex-wrap items-center gap-2 rounded-lg border bg-background px-3 py-2"
            >
              <span className="min-w-24 flex-1 wrap-anywhere">{name}</span>
              <Input
                className="w-20"
                inputMode="decimal"
                value={String(item.quantity ?? "1")}
                aria-label={`Количество: ${name}`}
                disabled={disabled}
                onChange={(event) =>
                  onChange(
                    items.map((old, i) =>
                      i === index
                        ? {
                            ...old,
                            quantity: event.target.value.replace(",", "."),
                          }
                        : old,
                    ),
                  )
                }
              />
              <strong className="tabular-nums">{money(amount)}</strong>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Удалить товар: ${name}`}
                disabled={disabled}
                onClick={() => onChange(items.filter((_, i) => i !== index))}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function VisitRetailPicker({
  items,
  catalog,
  disabled,
  onChange,
  error,
}: SelectionProps & { error?: string }) {
  const available = catalog?.filter(
    (row) => !items.some((item) => item.retailItemId === row.recordID),
  );
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-muted p-3">
      <ReferencePicker
        module="retail_items"
        label="Добавить товар"
        value=""
        allowedRecordIds={available?.map((row) => row.recordID) ?? []}
        filters={{ "filter.active": "true" }}
        disabled={disabled || !available?.length || items.length >= 50}
        onChange={(retailItemId) => {
          if (available?.some((row) => row.recordID === retailItemId))
            onChange([...items, { retailItemId, quantity: "1" }]);
        }}
      />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {available && !available.length ? (
        <p className="text-sm text-muted-foreground">
          Нет доступных товаров для добавления
        </p>
      ) : null}
    </div>
  );
}
