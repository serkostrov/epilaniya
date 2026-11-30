"use client";

import { useId } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";

export function Pagination({
  total,
  offset,
  limit,
  onChange,
  onPageSizeChange,
  inset = false,
}: {
  total: number;
  offset: number;
  limit: number;
  onChange: (offset: number) => void;
  onPageSizeChange?: (limit: number) => void;
  /** Add side padding when this footer sits directly inside a bordered panel. */
  inset?: boolean;
}) {
  const id = useId();
  const safeLimit = Math.max(1, limit);
  const page = Math.floor(offset / safeLimit) + 1;
  const pages = Math.max(1, Math.ceil(total / safeLimit));
  return (
    <nav
      aria-label="Страницы списка"
      className="pagination"
      data-inset={inset || undefined}
    >
      <p aria-live="polite">
        {total
          ? `${Math.min(offset + 1, total)}–${Math.min(offset + safeLimit, total)} из ${new Intl.NumberFormat("ru-RU").format(total)}`
          : "Нет записей"}
      </p>
      <div className="pagination-controls">
        {onPageSizeChange && (
          <div className="pagination-size">
            <label htmlFor={id}>На странице</label>
            <NativeSelect
              id={id}
              aria-label="На странице"
              value={String(safeLimit)}
              onChange={(event) => onPageSizeChange(Number(event.target.value))}
            >
              {[...new Set([20, 50, 100, safeLimit])]
                .sort((a, b) => a - b)
                .map((size) => (
                  <NativeSelectOption key={size} value={size}>
                    {size}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </div>
        )}
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Предыдущая страница"
          disabled={offset <= 0}
          onClick={() => onChange(Math.max(0, offset - safeLimit))}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <span
          className="tabular-nums"
          aria-label={`Страница ${page} из ${pages}`}
        >
          {page} / {pages}
        </span>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Следующая страница"
          disabled={offset + safeLimit >= total}
          onClick={() => onChange(offset + safeLimit)}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
}
