import type { RecordData } from "@/lib/types";
import { transitionRoleIds } from "@/features/leads/lead-utils";
import type { StatusTone } from "@/components/shared/status-badge";
import { needsSourceVisitCorrection } from "./edit-model";

export const visitAttendanceStatuses = [
  { code: "booked", label: "Ожидание", tone: "success" },
  { code: "arrived", label: "Пришёл", tone: "warning" },
  { code: "no_show", label: "Не пришёл", tone: "danger" },
  { code: "confirmed", label: "Подтвердил", tone: "info" },
] as const satisfies readonly {
  code: string;
  label: string;
  tone: StatusTone;
}[];

export function visitAttendanceStatus(code: unknown) {
  return visitAttendanceStatuses.find((status) => status.code === code);
}

export function visitAttendanceChoices(states: RecordData[]) {
  return visitAttendanceStatuses.flatMap((status) => {
    const matches = states.filter(
      (state) =>
        state.entity_kind === "visit" &&
        state.code === status.code &&
        String(state.active) === "true",
    );
    // A duplicated configuration cannot choose an authoritative state ID.
    return matches.length === 1
      ? [{ ...status, stateId: matches[0].recordID }]
      : [];
  });
}

export function availableVisitTransitions(
  visit: RecordData,
  transitions: RecordData[],
  states: RecordData[],
  actor: { roleIds?: string[]; superuser: boolean },
) {
  const sourceCorrection = needsSourceVisitCorrection(visit);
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
      (!sourceCorrection && transition.action_code === "cancel") ||
      !String(transition.action_code ?? "").trim() ||
      (!sourceCorrection && target.code === "cancelled") ||
      (!actor.superuser &&
        !transitionRoleIds(transition.allowed_role_ids_json).some((id) =>
          roleIds.has(id),
        ))
    )
      return [];
    return [{ transition, target }];
  });
}

export function visitTransitionRequiresReason(transition: RecordData) {
  let conditions: unknown = transition.conditions_json;
  if (typeof conditions === "string") {
    try {
      conditions = JSON.parse(conditions);
    } catch {
      return false;
    }
  }
  return (
    Array.isArray(conditions) &&
    conditions.some(
      (condition) =>
        condition &&
        typeof condition === "object" &&
        condition.field === "reason" &&
        condition.op === "required",
    )
  );
}

export function availableVisitCancellations(
  visit: RecordData,
  transitions: RecordData[],
  states: RecordData[],
  actor: { roleIds?: string[]; superuser: boolean },
) {
  const roles = new Set((actor.roleIds ?? []).map(String));
  return transitions
    .flatMap((transition) => {
      const target = states.find(
        (state) => state.recordID === transition.to_state_id,
      );
      if (
        transition.entity_kind !== "visit" ||
        transition.from_state_id !== visit.state_id ||
        String(transition.active) !== "true" ||
        transition.action_code !== "cancel" ||
        !target ||
        target.entity_kind !== "visit" ||
        String(target.active) !== "true" ||
        String(target.occupies_slot) !== "false" ||
        String(target.counts_as_attended) !== "false" ||
        (!actor.superuser &&
          !transitionRoleIds(transition.allowed_role_ids_json).some((id) =>
            roles.has(id),
          ))
      )
        return [];
      return [{ transition, target }];
    })
    .filter(
      (item, i, all) =>
        all.findIndex(
          (other) => other.target.recordID === item.target.recordID,
        ) === i,
    );
}
