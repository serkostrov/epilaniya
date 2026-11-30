"use client";

import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableHeader,
  TableHead,
  TableRow,
  TableBody,
  TableCell,
  TableCaption,
} from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "./async-state";
import { cn } from "@/lib/utils";
import type { RecordData } from "@/lib/types";

export type DataColumn<T extends RecordData = RecordData> = {
  key: string;
  label: string;
  render?: (record: T) => ReactNode;
  sortable?: boolean;
};
export type DataTableProps<T extends RecordData = RecordData> = {
  columns: DataColumn<T>[];
  records: T[];
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  emptyTitle?: string;
  emptyDescription?: string;
  onRowClick?: (record: T) => void;
  activateRows?: boolean;
  caption?: string;
  sort?: { key: string; direction: "asc" | "desc" };
  onSort?: (key: string) => void;
};

function valueLabel(value: unknown): ReactNode {
  if (value == null || value === "") return "—";
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "object") return "Составные данные";
  return String(value);
}

export function DataTable<T extends RecordData>({
  columns,
  records,
  loading,
  error,
  onRetry,
  emptyTitle,
  emptyDescription,
  onRowClick,
  activateRows = false,
  caption,
  sort,
  onSort,
}: DataTableProps<T>) {
  if (error) return <ErrorState error={error} onRetry={onRetry} />;
  if (loading && records.length === 0) return <LoadingState />;
  if (records.length === 0)
    return (
      <EmptyState
        title={emptyTitle ?? "Записи не найдены"}
        description={
          emptyDescription ??
          "Попробуйте изменить фильтры или добавить первую запись."
        }
      />
    );
  return (
    <div className="data-table" aria-busy={loading || undefined}>
      <Table>
        {caption && <TableCaption className="sr-only">{caption}</TableCaption>}
        <TableHeader>
          <TableRow>
            {columns.map((column) => (
              <TableHead
                key={column.key}
                className="h-12 px-4"
                scope="col"
                aria-sort={
                  sort?.key === column.key
                    ? sort.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : undefined
                }
              >
                {column.sortable && onSort ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="-ml-4"
                    onClick={() => onSort(column.key)}
                  >
                    {column.label}
                    {sort?.key !== column.key ? (
                      <ArrowUpDown aria-hidden="true" data-icon="inline-end" />
                    ) : sort.direction === "asc" ? (
                      <ArrowUp aria-hidden="true" data-icon="inline-end" />
                    ) : (
                      <ArrowDown aria-hidden="true" data-icon="inline-end" />
                    )}
                  </Button>
                ) : (
                  column.label
                )}
              </TableHead>
            ))}
            {onRowClick && (
              <TableHead scope="col">
                <span className="sr-only">Действия</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((record) => (
            <TableRow
              key={record.recordID}
              tabIndex={activateRows && onRowClick ? 0 : undefined}
              className={cn(
                activateRows &&
                  onRowClick &&
                  "cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
              )}
              onClick={
                activateRows && onRowClick
                  ? (event) => {
                      if (
                        event.defaultPrevented ||
                        event.button !== 0 ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.altKey ||
                        event.shiftKey
                      )
                        return;
                      if (
                        (event.target as HTMLElement).closest(
                          'button, a, input, select, textarea, [role="button"], [role="combobox"], [role="checkbox"], [contenteditable="true"]',
                        )
                      )
                        return;
                      if (window.getSelection()?.toString()) return;
                      onRowClick(record);
                    }
                  : undefined
              }
              onKeyDown={
                activateRows && onRowClick
                  ? (event) => {
                      if (
                        event.target !== event.currentTarget ||
                        (event.key !== "Enter" && event.key !== " ")
                      )
                        return;
                      event.preventDefault();
                      onRowClick(record);
                    }
                  : undefined
              }
            >
              {columns.map((column) => (
                <TableCell key={column.key} className="h-16 px-4 py-3">
                  {column.render
                    ? column.render(record)
                    : valueLabel(record[column.key])}
                </TableCell>
              ))}
              {onRowClick && (
                <TableCell className="px-4">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Открыть запись ${String(record.full_name ?? record.name ?? record.title ?? record.recordID)}`}
                    data-open-record-id={record.recordID}
                    onClick={() => onRowClick(record)}
                  >
                    <ArrowUpRight aria-hidden="true" />
                  </Button>
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {loading && (
        <span role="status" className="sr-only">
          Обновляем данные…
        </span>
      )}
    </div>
  );
}
