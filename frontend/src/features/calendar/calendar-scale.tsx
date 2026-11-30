"use client";

import { useEffect, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { useWorkspace } from "@/features/workspace/workspace-provider";

export type CalendarScaleMinutes = 5 | 10 | 15;
const DEFAULT_SCALE: CalendarScaleMinutes = 15;
const validScale = (value: string | null): CalendarScaleMinutes =>
  value === "5" || value === "10" || value === "15"
    ? (Number(value) as CalendarScaleMinutes)
    : DEFAULT_SCALE;

export function useCalendarScale() {
  const { identity, networkId } = useWorkspace();
  const key = `epilaniya:calendar-scale:${identity.userId}:${networkId}`;
  const [scale, setScale] = useState<CalendarScaleMinutes>(DEFAULT_SCALE);
  useEffect(() => {
    try {
      setScale(validScale(localStorage.getItem(key)));
    } catch {
      setScale(DEFAULT_SCALE);
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) setScale(validScale(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  const changeScale = (next: CalendarScaleMinutes) => {
    setScale(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      /* Still works for this session. */
    }
    window.dispatchEvent(
      new StorageEvent("storage", { key, newValue: String(next) }),
    );
  };
  return [scale, changeScale] as const;
}

export function CalendarScaleControl({
  compact = false,
}: {
  compact?: boolean;
}) {
  const [scale, changeScale] = useCalendarScale();
  if (compact)
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={`Масштаб журнала: ${scale} минут`}
            title={`Масштаб журнала: ${scale} минут`}
          >
            <SlidersHorizontal aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          <DropdownMenuLabel>Масштаб журнала</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={String(scale)}
            onValueChange={(value) =>
              changeScale(Number(value) as CalendarScaleMinutes)
            }
          >
            <DropdownMenuRadioItem value="5">5 минут</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="10">10 минут</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="15">15 минут</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return (
    <Field className="max-w-sm">
      <FieldLabel htmlFor="calendar-scale">Масштаб журнала</FieldLabel>
      <NativeSelect
        id="calendar-scale"
        aria-label="Масштаб журнала записи"
        value={String(scale)}
        onChange={(event) =>
          changeScale(Number(event.target.value) as CalendarScaleMinutes)
        }
      >
        <NativeSelectOption value="5">5 минут</NativeSelectOption>
        <NativeSelectOption value="10">10 минут</NativeSelectOption>
        <NativeSelectOption value="15">15 минут</NativeSelectOption>
      </NativeSelect>
      <FieldDescription>
        Личный масштаб отображения дневного журнала в этом браузере. Правило
        допустимого шага записи задаётся отдельно в «Правилах записи».
      </FieldDescription>
    </Field>
  );
}
