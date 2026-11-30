import type { RecordData } from "@/lib/types";

export type LeadActor = {
  superuser: boolean;
  roleIds?: string[];
};

/**
 * Corteza role ids arrive as JSON in lifecycle transition records. Keep this
 * parser defensive: an invalid configuration must hide the transition until
 * the server can validate it, rather than making up a permission.
 */
export function transitionRoleIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function visibleLeadTransitions(
  lead: RecordData,
  transitions: RecordData[],
  actor: LeadActor,
) {
  const roleIds = new Set((actor.roleIds ?? []).map(String));
  return transitions.filter((transition) => {
    if (String(transition.active) === "false") return false;
    if (String(transition.entity_kind) !== "lead") return false;
    if (String(transition.from_state_id) !== String(lead.stage_id))
      return false;
    if (actor.superuser) return true;
    const allowed = transitionRoleIds(transition.allowed_role_ids_json);
    return allowed.some((roleId) => roleIds.has(roleId));
  });
}

export function sortLeadStates(states: RecordData[]) {
  return [...states].sort(
    (left, right) =>
      Number(left.sort_order ?? 0) - Number(right.sort_order ?? 0) ||
      String(left.recordID).localeCompare(String(right.recordID), "en", {
        numeric: true,
      }),
  );
}

/** Conditions and refusal targets are configuration owned. */
export function transitionNeedsReason(transition: RecordData): boolean {
  const raw = transition.conditions_json;
  let conditions = raw;
  if (typeof raw === "string") {
    try {
      conditions = JSON.parse(raw) as unknown;
    } catch {
      conditions = undefined;
    }
  }
  const hasConditions = Array.isArray(conditions)
    ? conditions.length > 0
    : Boolean(
        conditions &&
        typeof conditions === "object" &&
        Object.keys(conditions).length > 0,
      );
  return hasConditions;
}
