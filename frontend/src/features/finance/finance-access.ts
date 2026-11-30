import type { Actor } from "@/lib/types";

export function canReadFinanceOverview(actor: Actor): boolean {
  return (
    actor.superuser ||
    actor.roles.some((role) =>
      ["owner", "epilaniya-owner", "epilaniya_owner"].includes(role),
    )
  );
}
