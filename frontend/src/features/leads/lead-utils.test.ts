import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "@/lib/types";
import {
  sortLeadStates,
  transitionNeedsReason,
  transitionRoleIds,
  visibleLeadTransitions,
} from "./lead-utils";

const record = (values: Record<string, unknown>): RecordData => ({
  recordID: String(values.recordID ?? "1"),
  module: "leads",
  revision: 1,
  ...values,
});

test("parses configured transition role ids without trusting malformed JSON", () => {
  assert.deepEqual(transitionRoleIds(["7", 8]), ["7", "8"]);
  assert.deepEqual(transitionRoleIds('["7"]'), ["7"]);
  assert.deepEqual(transitionRoleIds("not-json"), []);
});

test("shows only transitions allowed for the current lead and role", () => {
  const lead = record({ stage_id: "10" });
  const transitions = [
    record({
      recordID: "a",
      entity_kind: "lead",
      from_state_id: "10",
      to_state_id: "11",
      allowed_role_ids_json: ["7"],
    }),
    record({
      recordID: "b",
      entity_kind: "lead",
      from_state_id: "10",
      to_state_id: "12",
      allowed_role_ids_json: ["8"],
    }),
    record({
      recordID: "c",
      entity_kind: "visit",
      from_state_id: "10",
      to_state_id: "13",
      allowed_role_ids_json: ["7"],
    }),
  ];
  assert.deepEqual(
    visibleLeadTransitions(lead, transitions, {
      superuser: false,
      roleIds: ["7"],
    }).map((item) => item.recordID),
    ["a"],
  );
});

test("sorts stages by configured order", () => {
  const stages = [
    record({ recordID: "2", sort_order: "20" }),
    record({ recordID: "1", sort_order: "10" }),
  ];
  assert.deepEqual(
    sortLeadStates(stages).map((item) => item.recordID),
    ["1", "2"],
  );
});

test("opens configured conditions without inferring a requirement from the stage code", () => {
  assert.equal(
    transitionNeedsReason(
      record({ conditions_json: [{ field: "note", op: "required" }] }),
    ),
    true,
  );
  assert.equal(
    transitionNeedsReason(
      record({ conditions_json: "[]", to_state_code: "refused" }),
    ),
    false,
  );
  assert.equal(transitionNeedsReason(record({ conditions_json: [] })), false);
});
