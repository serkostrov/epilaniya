import { Check, Clock3, Minus, Plus } from "lucide-react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { visitAttendanceStatuses } from "./visit-status";

const icons = { booked: Clock3, arrived: Plus, no_show: Minus, confirmed: Check };

export function VisitStatusButtons({
  choices,
  selected,
  disabled,
  onSelect,
}: {
  choices: ReturnType<typeof import("./visit-status").visitAttendanceChoices>;
  selected?: string;
  disabled?: boolean;
  onSelect: (stateId: string) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      value={selected ?? ""}
      disabled={disabled}
      aria-label="Статус записи"
      size="sm"
      variant="outline"
      className="max-w-full flex-wrap"
      onValueChange={(stateId) => { if (stateId) onSelect(stateId); }}
    >
      {visitAttendanceStatuses.map(({ code, label }) => {
        const Icon = icons[code];
        const choice = choices.find((item) => item.code === code);
        return (
          <ToggleGroupItem
            key={code}
            value={choice?.stateId ?? code}
            disabled={!choice}
            className="min-h-9 gap-1.5 rounded-lg px-2.5 data-[state=on]:bg-foreground data-[state=on]:text-background"
          >
            <Icon aria-hidden="true" data-icon="inline-start" />
            {label}
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}
