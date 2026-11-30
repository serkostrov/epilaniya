import { Badge } from "@/components/ui/badge";

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";
export function StatusBadge({
  label,
  tone = "neutral",
}: {
  label: string;
  tone?: StatusTone;
}) {
  return (
    <Badge
      variant={tone}
      className="status-badge h-auto min-h-6 gap-1.5 px-2.5 py-1"
      data-tone={tone}
    >
      <span className="status-dot" aria-hidden="true" />
      {label}
    </Badge>
  );
}
