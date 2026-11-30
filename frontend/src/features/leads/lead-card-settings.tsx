"use client";

import { useEffect, useMemo, useState } from "react";
import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldSet, FieldLegend } from "@/components/ui/field";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  defaultLeadCardPreferences,
  type LeadCardPreferences,
} from "./lead-board";

const preferenceLabels: Array<[keyof LeadCardPreferences, string]> = [
  ["source", "Источник"],
  ["branch", "Филиал"],
  ["owner", "Ответственный"],
  ["service", "Услуга"],
  ["nextContact", "Следующий контакт"],
  ["preferredAt", "Желаемое время"],
  ["origin", "Способ обращения"],
  ["note", "Комментарий"],
];

function storageKey(userId: string, networkId: string) {
  return `epilaniya:lead-card-preferences:v1:${encodeURIComponent(userId)}:${encodeURIComponent(networkId)}`;
}

function readPreferences(raw: string | null): LeadCardPreferences {
  if (!raw) return { ...defaultLeadCardPreferences };
  try {
    const value = JSON.parse(raw) as Partial<LeadCardPreferences>;
    return Object.fromEntries(
      preferenceLabels.map(([key]) => [
        key,
        typeof value[key] === "boolean"
          ? value[key]
          : defaultLeadCardPreferences[key],
      ]),
    ) as LeadCardPreferences;
  } catch {
    return { ...defaultLeadCardPreferences };
  }
}

export function useLeadCardPreferences(userId: string, networkId: string) {
  const key = useMemo(() => storageKey(userId, networkId), [userId, networkId]);
  const [preferences, setPreferences] = useState<LeadCardPreferences>(() => ({
    ...defaultLeadCardPreferences,
  }));
  const [readyKey, setReadyKey] = useState<string>();

  useEffect(() => {
    try {
      setPreferences(readPreferences(window.localStorage.getItem(key)));
    } catch {
      setPreferences({ ...defaultLeadCardPreferences });
    } finally {
      setReadyKey(key);
    }
  }, [key]);

  useEffect(() => {
    if (readyKey !== key) return;
    try {
      window.localStorage.setItem(key, JSON.stringify(preferences));
    } catch {
      // Presentation preferences remain available for this session.
    }
  }, [key, preferences, readyKey]);

  return [preferences, setPreferences] as const;
}

export function LeadCardSettingsDrawer({
  open,
  onOpenChange,
  preferences,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preferences: LeadCardPreferences;
  onChange: (preferences: LeadCardPreferences) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Поля карточки</SheetTitle>
          <SheetDescription className="sr-only">
            Выбор полей, которые отображаются в карточках сделок
          </SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6">
          <FieldSet>
            <FieldLegend>Показывать в карточке</FieldLegend>
            {preferenceLabels.map(([key, label]) => (
              <label key={key} className="flex items-center gap-3 text-sm">
                <Checkbox
                  checked={preferences[key]}
                  onCheckedChange={(checked) =>
                    onChange({ ...preferences, [key]: checked === true })
                  }
                />
                {label}
              </label>
            ))}
          </FieldSet>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function LeadCardSettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onClick}
      aria-label="Настроить поля карточки"
      title="Настроить поля карточки"
    >
      <Settings2 data-icon="inline-start" />
      Поля карточки
    </Button>
  );
}
