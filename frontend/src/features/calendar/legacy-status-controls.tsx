"use client";

import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/shared/status-badge";
import { sourceStatusChoices, selectedSourceStatus } from "./legacy-status-model";

export function LegacyStatusControls({ value, disabled, onSelect }: { value: string; disabled: boolean; onSelect: (value: string) => void }) {
  const current = selectedSourceStatus(value);
  return <section className="flex min-w-0 flex-col gap-3" aria-label="Статус записи">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Статус записи</h3>{current ? <StatusBadge label={current.label} tone={current.tone} /> : <span className="text-sm">{value || "Не указан"}</span>}</div>
    <div className="flex flex-wrap gap-2">{sourceStatusChoices.map((choice) => {
      const selected = current?.code === choice.code;
      return <Button key={choice.code} type="button" variant="outline" size="sm" disabled={disabled || selected} aria-pressed={selected} className="h-auto min-h-9 gap-1.5 px-2" onClick={() => onSelect(choice.sourceValue)}><StatusBadge label={choice.label} tone={choice.tone} />{selected ? " ✓" : ""}</Button>;
    })}</div>
  </section>;
}
