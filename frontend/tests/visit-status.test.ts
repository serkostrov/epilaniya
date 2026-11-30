import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "@/lib/types";
import { availableVisitCancellations, availableVisitTransitions, visitTransitionRequiresReason } from "../src/features/visits/visit-status";

const record = (recordID: string, values: Record<string, unknown>) =>
  ({ recordID, module: "", revision: 1, ...values }) as RecordData;

test("visit status choices contain only permitted transitions and keep cancellation in WF-05", () => {
  const visit = record("visit-1", { state_id: "booked" });
  const states = [
    record("confirmed", {
      entity_kind: "visit",
      code: "confirmed",
      active: true,
    }),
    record("cancelled", {
      entity_kind: "visit",
      code: "cancelled",
      active: true,
    }),
    record("lead", { entity_kind: "lead", code: "confirmed", active: true }),
  ];
  const transitions = [
    record("allowed", {
      entity_kind: "visit",
      from_state_id: "booked",
      to_state_id: "confirmed",
      action_code: "confirm",
      allowed_role_ids_json: ["admin"],
      active: true,
    }),
    record("other-role", {
      entity_kind: "visit",
      from_state_id: "booked",
      to_state_id: "confirmed",
      action_code: "complete",
      allowed_role_ids_json: ["master"],
      active: true,
    }),
    record("cancel", {
      entity_kind: "visit",
      from_state_id: "booked",
      to_state_id: "cancelled",
      action_code: "cancel",
      allowed_role_ids_json: ["admin"],
      active: true,
    }),
    record("wrong-entity", {
      entity_kind: "visit",
      from_state_id: "booked",
      to_state_id: "lead",
      action_code: "confirm",
      allowed_role_ids_json: ["admin"],
      active: true,
    }),
  ];
  assert.deepEqual(
    availableVisitTransitions(visit, transitions, states, {
      roleIds: ["admin"],
      superuser: false,
    }).map(({ transition }) => transition.recordID),
    ["allowed"],
  );
});

test("imported visits can choose a configured cancellation and show required reason", () => {
  const visit = record("visit-2", { state_id: "booked", source_legacy_visit_id: "source-2" });
  const states = [record("cancelled", { entity_kind: "visit", code: "cancelled", active: true })];
  const transition = record("cancel", {
    entity_kind: "visit", from_state_id: "booked", to_state_id: "cancelled",
    action_code: "cancel", allowed_role_ids_json: ["admin"], active: true,
    conditions_json: [{ field: "reason", op: "required" }],
  });
  assert.deepEqual(
    availableVisitTransitions(visit, [transition], states, { roleIds: ["admin"], superuser: false })
      .map(({ transition: item }) => item.recordID),
    ["cancel"],
  );
  assert.equal(visitTransitionRequiresReason(transition), true);
  assert.equal(visitTransitionRequiresReason(record("confirm", { conditions_json: [] })), false);
});


test("cancellation choices require an active role-permitted cancel transition to a non-occupying, non-attended visit state", () => {
  const visit = record("1", { state_id: "booked" });
  const states = [record("cancelled", { entity_kind: "visit", active: true, occupies_slot: false, counts_as_attended: false }), record("occupied", { entity_kind: "visit", active: true, occupies_slot: true, counts_as_attended: false }), record("unknown", { entity_kind: "visit", active: true })];
  const base = { entity_kind: "visit", from_state_id: "booked", to_state_id: "cancelled", active: true, action_code: "cancel", allowed_role_ids_json: ["admin"] };
  const transitions = [record("valid", base), record("duplicate", base), record("other-action", { ...base, action_code: "finish" }), record("other-role", { ...base, allowed_role_ids_json: ["master"] }), record("other-state", { ...base, from_state_id: "arrived" }), record("inactive", { ...base, active: false }), record("occupied", { ...base, to_state_id: "occupied" }), record("unknown", { ...base, to_state_id: "unknown" })];
  assert.deepEqual(availableVisitCancellations(visit, transitions, states, { roleIds: ["admin"], superuser: false }).map(({ target }) => target.recordID), ["cancelled"]);
  assert.deepEqual(availableVisitCancellations(visit, transitions, states, { roleIds: [], superuser: false }), []);
});
