"use client";
import { useId, useLayoutEffect, useRef, useState } from "react";
import useSWR from "swr";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { ErrorState } from "@/components/shared/async-state";
import {
  canReadVisitCategories,
  loadVisitCategoryLabels,
  VisitCategorySelection,
  visitCategoryIds,
} from "./category-model";

type Props = {
  branchId: string;
  value: string[];
  existing: string[];
  disabled: boolean;
  invalid?: boolean;
  onChange: (ids: string[]) => void;
};
export function VisitCategoriesField(props: Props) {
  const { identity, networkId, schema } = useWorkspace();
  if (!canReadVisitCategories(schema)) return null;
  return (
    <ScopedCategoriesField
      key={JSON.stringify([
        identity.userId,
        networkId,
        props.branchId,
        schema.actor,
        schema.permissions,
      ])}
      {...props}
      networkId={networkId}
      userId={identity.userId}
    />
  );
}
function ScopedCategoriesField({
  networkId,
  userId,
  branchId,
  value,
  existing,
  disabled,
  invalid,
  onChange,
}: Props & { networkId: string; userId: string }) {
  const id = useId();
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const selection = useRef<VisitCategorySelection | null>(null),
    active = useRef(false);
  const live = useRef({ disabled, value });
  live.current = { disabled, value };
  useLayoutEffect(() => {
    active.current = true;
    const current = new VisitCategorySelection(networkId, branchId, existing);
    selection.current = current;
    return () => {
      active.current = false;
      current.stop();
    };
    // VisitEditor owns the visit lifetime; this field remounts for access and branch changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const ids = [...new Set([...value, ...existing])].sort();
  const labels = useSWR(
    ["visit-category-labels", userId, networkId, branchId, ids.join(",")],
    () => loadVisitCategoryLabels(networkId, branchId, ids),
  );
  const blocked = disabled || pending || !labels.data || Boolean(labels.error);
  async function choose(categoryId: string) {
    if (
      !categoryId ||
      blocked ||
      live.current.value.includes(categoryId) ||
      live.current.value.length >= 50
    )
      return;
    setPending(true);
    setError("");
    try {
      const result = await selection.current!.choose(categoryId);
      if (!active.current || "ignored" in result || live.current.disabled)
        return;
      onChange(
        visitCategoryIds([...live.current.value, result.record.recordID]),
      );
    } catch (failure) {
      if (active.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось выбрать категорию",
        );
    } finally {
      if (active.current) setPending(false);
    }
  }
  return (
    <Field data-invalid={invalid || Boolean(error)}>
      <FieldLabel htmlFor={id}>Категории</FieldLabel>
      <VisitCategoryChips
        ids={value}
        records={labels.data ?? []}
        loading={!labels.data && !labels.error}
        disabled={blocked}
        onRemove={(categoryId) => {
          if (!blocked) {
            setError("");
            onChange(value.filter((id) => id !== categoryId));
          }
        }}
      />
      <ReferencePicker
        id={id}
        module="visit_categories"
        label="Добавить категорию"
        value=""
        onChange={(id) => void choose(id)}
        filters={{ "filter.branch_id": branchId, "filter.active": "true" }}
        disabled={blocked || value.length >= 50}
        invalid={invalid}
      />
      {(labels.data ?? [])
        .filter(
          (row) =>
            existing.includes(row.recordID) &&
            row.active === false &&
            !value.includes(row.recordID),
        )
        .map((row) => (
          <Button
            key={row.recordID}
            type="button"
            variant="outline"
            disabled={blocked || value.length >= 50}
            aria-label={`Вернуть категорию: ${recordLabel(row)}`}
            onClick={() => void choose(row.recordID)}
          >
            {recordLabel(row)}
          </Button>
        ))}
      {labels.error ? (
        <ErrorState
          error={labels.error.message}
          onRetry={() => void labels.mutate()}
        />
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}

export function VisitCategoryChips({
  ids,
  records,
  loading = false,
  disabled = false,
  onRemove,
}: {
  ids: readonly string[];
  records: readonly RecordData[];
  loading?: boolean;
  disabled?: boolean;
  onRemove?: (id: string) => void;
}) {
  if (!ids.length) return <span className="text-muted-foreground">—</span>;
  const byId = new Map(records.map((row) => [row.recordID, row]));
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Категории записи">
      {ids.map((id, index) => {
        const record = byId.get(id),
          name = record
            ? recordLabel(record)
            : loading
              ? "…"
              : `Категория недоступна${ids.length > 1 ? ` ${index + 1}` : ""}`;
        return (
          <li key={id} className="flex items-center gap-1">
            <Badge variant="secondary">{name}</Badge>
            {onRemove ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={`Снять категорию: ${name}`}
                onClick={() => onRemove(id)}
              >
                Снять
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function VisitCategoryNames({ record }: { record: RecordData }) {
  const { schema } = useWorkspace();
  return canReadVisitCategories(schema) ? (
    <ScopedVisitCategoryNames record={record} />
  ) : (
    <span className="text-muted-foreground">Недоступно</span>
  );
}
function ScopedVisitCategoryNames({ record }: { record: RecordData }) {
  const { identity, networkId } = useWorkspace();
  const ids = visitCategoryIds(record.category_ids),
    branchId = String(record.branch_id);
  const labels = useSWR(
    [
      "visit-category-labels",
      identity.userId,
      networkId,
      branchId,
      ids.join(","),
    ],
    () => loadVisitCategoryLabels(networkId, branchId, ids),
  );
  if (labels.error)
    return (
      <ErrorState
        error={labels.error.message}
        onRetry={() => void labels.mutate()}
      />
    );
  return (
    <VisitCategoryChips
      ids={ids}
      records={labels.data ?? []}
      loading={!labels.data}
    />
  );
}
