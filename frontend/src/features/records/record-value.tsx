"use client";
import { createContext, use, type ReactNode } from "react";
import useSWR from "swr";
import { ApiError, api, recordPath } from "@/lib/api";
import { dateLabel, money, minorToDecimal, recordLabel } from "@/lib/format";
import type { FieldDefinition, RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { StatusBadge } from "@/components/shared/status-badge";
import { ErrorState } from "@/components/shared/async-state";
import { ReferenceLabel } from "./reference-picker";
import {
  presentationSourceLabel,
  presentationFieldValueVisibility,
} from "./presentation";

type LabelMap = Record<string, Record<string, string>>;
const LabelsContext = createContext<LabelMap | null>(null);
export function RecordLabels({
  records,
  fields,
  children,
}: {
  records: RecordData[];
  fields: ReadonlyArray<Pick<FieldDefinition, "name" | "reference">>;
  children:
    | ReactNode
    | ((
        labels: LabelMap,
        status: { error?: string; retry: () => void },
      ) => ReactNode);
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const readable = schema.permissions.readableModules;
  const requests: Record<string, string[]> = {};
  for (const field of fields)
    if (field.reference && (!readable || readable.includes(field.reference))) {
      const ids = records.flatMap((r) =>
        Array.isArray(r[field.name])
          ? (r[field.name] as string[])
          : r[field.name]
            ? [String(r[field.name])]
            : [],
      );
      requests[field.reference] = [
        ...new Set([...(requests[field.reference] ?? []), ...ids]),
      ].sort();
    }
  const key = Object.values(requests).some((ids) => ids.length)
    ? [
        "record-labels",
        identity.userId,
        networkId,
        branchId,
        schema.actor,
        schema.permissions,
        requests,
      ]
    : null;
  const labels = useSWR(key, async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(requests).map(async ([module, ids]) => {
          if (!ids.length) return [module, {}];
          const chunks = Array.from(
            { length: Math.ceil(ids.length / 100) },
            (_, index) => ids.slice(index * 100, (index + 1) * 100),
          );
          const results = await Promise.all(
            chunks.map((ids) =>
              api<RecordPage>(
                recordPath(module, networkId, {
                  ids: ids.join(","),
                  limit: 100,
                }),
              ),
            ),
          );
          return [
            module,
            Object.fromEntries(
              results
                .flatMap((p) => p.records)
                .map((r) => [r.recordID, recordLabel(r)]),
            ),
          ];
        }),
      ),
    ),
  );
  const fallback = Object.fromEntries(
    Object.entries(requests).map(([module, ids]) => [
      module,
      Object.fromEntries(
        ids.map((id) => [id, labels.error ? "Ошибка загрузки" : "…"]),
      ),
    ]),
  );
  const denied =
    labels.error instanceof ApiError &&
    (labels.error.status === 401 || labels.error.status === 403);
  const values = denied ? fallback : (labels.data ?? fallback);
  const retry = () => void labels.mutate();
  return (
    <LabelsContext value={values}>
      {typeof children === "function" ? (
        children(values, { error: labels.error?.message, retry })
      ) : (
        <>
          {labels.error ? (
            <ErrorState
              title="Не удалось загрузить названия связанных записей"
              error={labels.error.message}
              onRetry={retry}
            />
          ) : null}
          {children}
        </>
      )}
    </LabelsContext>
  );
}
function RelatedValue({ module, value }: { module: string; value: unknown }) {
  const labels = use(LabelsContext);
  if (labels) return <>{labels[module]?.[String(value)] ?? "Недоступно"}</>;
  return <ReferenceLabel module={module} value={value} />;
}
export function RecordValue({
  field,
  value,
}: {
  field: FieldDefinition;
  value: unknown;
}) {
  const { timeZone } = useWorkspace();
  if (
    value === undefined ||
    value === null ||
    value === "" ||
    !presentationFieldValueVisibility(field.name, value)
  )
    return <span className="text-muted-foreground">—</span>;
  const sourceLabel = presentationSourceLabel(field.name, value);
  if (sourceLabel !== value) return <>{String(sourceLabel)}</>;
  if (field.reference)
    return Array.isArray(value) ? (
      <>
        {value.map((v, i) => (
          <span key={String(v)}>
            {i ? ", " : ""}
            <RelatedValue module={field.reference!} value={v} />
          </span>
        ))}
      </>
    ) : (
      <RelatedValue module={field.reference} value={value} />
    );
  if (field.logical_type === "M")
    return (
      <span className="tabular-nums whitespace-nowrap">{money(value)}</span>
    );
  if (field.logical_type === "P")
    return <>{minorToDecimal(value).replace(".", ",")}%</>;
  if (field.logical_type === "B")
    return (
      <StatusBadge
        label={value ? "Да" : "Нет"}
        tone={value ? "success" : "neutral"}
      />
    );
  if (["D", "T"].includes(field.logical_type))
    return <>{dateLabel(value, timeZone, field.logical_type === "T")}</>;
  if (field.options)
    return (
      <StatusBadge
        label={field.options[String(value)] ?? String(value)}
        tone={
          ["cancelled", "failed", "overdue"].includes(String(value))
            ? "danger"
            : ["paid", "completed", "active", "posted", "published"].includes(
                  String(value),
                )
              ? "success"
              : "neutral"
        }
      />
    );
  if (typeof value === "object")
    return (
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-xs">
        {JSON.stringify(value, null, 2)}
      </pre>
    );
  return <>{String(value)}</>;
}
