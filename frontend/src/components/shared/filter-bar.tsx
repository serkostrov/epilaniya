"use client";

import { DatePicker } from "@/components/shared/date-time-picker";

import { useId, type ReactNode } from "react";
import { Search, RotateCcw } from "lucide-react";
import { cn } from "cn";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";

type BaseField = {
  id: string;
  label: string;
  placeholder?: string;
  className?: string;
};
export type FilterField = BaseField &
  (
    | { type: "text" | "date" }
    | { type: "switch" }
    | { type: "select"; options: { value: string; label: string }[] }
  );
export type FilterBarProps = {
  fields: FilterField[];
  value: Record<string, string>;
  onChange: (value: Record<string, string>) => void;
  children?: ReactNode;
  compact?: boolean;
  timeZone?: string;
};

export function FilterControl({
  field,
  value,
  onChange,
  compact = false,
  timeZone,
}: {
  field: FilterField;
  value: string;
  onChange: (value: string) => void;
  compact?: boolean;
  timeZone?: string;
}) {
  const id = useId();
  if (field.type === "switch")
    return (
      <Field
        orientation="horizontal"
        className={cn("filter-field min-h-10 w-auto gap-2", field.className)}
      >
        <Switch
          id={id}
          name={field.id}
          checked={value === "true"}
          onCheckedChange={(checked) => onChange(checked ? "true" : "")}
        />
        <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
      </Field>
    );
  return (
    <Field
      className={cn(
        field.type === "text"
          ? "filter-field filter-field-search w-auto min-w-40 max-w-[420px] flex-[1_1_250px] gap-1.5"
          : compact
            ? "filter-field w-auto min-w-32 flex-[0_1_150px] gap-1.5"
            : "filter-field w-auto min-w-40 flex-[0_1_190px] gap-1.5",
        field.className,
      )}
    >
      <FieldLabel htmlFor={id} className={compact ? "sr-only" : undefined}>
        {field.label}
      </FieldLabel>
      {field.type === "select" ? (
        <NativeSelect
          id={id}
          name={field.id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {!field.options.some((option) => option.value === "") && (
            <NativeSelectOption value="">
              {field.placeholder ?? "Все"}
            </NativeSelectOption>
          )}
          {field.options.map((option) => (
            <NativeSelectOption key={option.value} value={option.value}>
              {option.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : field.type === "date" ? (
        <DatePicker
          timeZone={timeZone}
          id={id}
          name={field.id}
          value={value}
          onChange={(value) => onChange(value)}
        />
      ) : (
        <InputGroup>
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            id={id}
            name={field.id}
            type="search"
            autoComplete="off"
            placeholder={field.placeholder ?? "Найти…"}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        </InputGroup>
      )}
    </Field>
  );
}

/** One controlled filter surface; the screen owns URL state and fetching. */
export function FilterBar({
  fields,
  value,
  onChange,
  children,
  compact = false,
  timeZone,
}: FilterBarProps) {
  const active = fields.some((field) => Boolean(value[field.id]));
  return (
    <div className="filter-bar" role="search" aria-label="Фильтры списка">
      <FieldGroup className="filter-fields flex-row flex-wrap items-end gap-3">
        {fields.map((field) => {
          const update = (next: string) =>
            onChange({ ...value, [field.id]: next });
          return (
            <FilterControl
              key={field.id}
              field={field}
              value={value[field.id] ?? ""}
              onChange={update}
              compact={compact}
              timeZone={timeZone}
            />
          );
        })}
      </FieldGroup>
      {(active || children) && (
        <div className="filter-actions">
          {active && (
            <Button
              type="button"
              variant="ghost"
              onClick={() =>
                onChange({
                  ...value,
                  ...Object.fromEntries(fields.map((field) => [field.id, ""])),
                })
              }
            >
              <RotateCcw aria-hidden="true" data-icon="inline-start" />
              Сбросить
            </Button>
          )}
          {children}
        </div>
      )}
    </div>
  );
}
