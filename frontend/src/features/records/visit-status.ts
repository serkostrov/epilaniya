import type { RecordData } from "@/lib/types";
import { transitionRoleIds } from "@/features/leads/lead-utils";

export function availableVisitTransitions(
  visit: RecordData,
  transitions: RecordData[],
  states: RecordData[],
  actor: { roleIds?: string[]; superuser: boolean },
) {
  const targets = new Map(states.map((state) => [state.recordID, state]));
  const roleIds = new Set((actor.roleIds ?? []).map(String));
  return transitions.flatMap((transition) => {
    const target = targets.get(String(transition.to_state_id));
    if (
      String(transition.active) !== "true" ||
      transition.entity_kind !== "visit" ||
      String(transition.from_state_id) !== String(visit.state_id) ||
      !target ||
      String(target.active) !== "true" ||
      target.entity_kind !== "visit" ||
      // Cancellation has its own WF-05 action with a cutoff and reason.
      transition.action_code === "cancel" ||
      !String(transition.action_code ?? "").trim() ||
      target.code === "cancelled" ||
      (!actor.superuser &&
        !transitionRoleIds(transition.allowed_role_ids_json).some((id) =>
          roleIds.has(id),
        ))
    )
      return [];
    return [{ transition, target }];
  });
}
