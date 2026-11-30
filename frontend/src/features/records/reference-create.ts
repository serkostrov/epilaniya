import type { ActionOutcome, ModuleDefinition, RecordData } from "@/lib/types";
import { referenceIds } from "./reference-options";

export type ReferenceCreateContext = {
  scope: string;
  selectedValue: string;
  module: string;
  networkId: string;
  filters: Record<string, string>;
  createBranchId?: string;
};

/** Only visit-category branch ownership is a create context, not a field seed. */
export function referenceConfigCreate(
  definition: ModuleDefinition | undefined,
  filters: Record<string, string>,
  allowedBranchIds: readonly string[],
): { initial: Record<string, unknown>; createBranchId?: string } | null {
  if (!definition) return null;
  const initial: Record<string, unknown> = {};
  let createBranchId: string | undefined;
  if (definition.handle === "visit_categories") {
    const branch = filters["filter.branch_id"];
    if (typeof branch !== "string" || !allowedBranchIds.includes(branch))
      return null;
    try {
      referenceIds([branch]);
    } catch {
      return null;
    }
    createBranchId = branch;
  }
  for (const [filter, raw] of Object.entries(filters)) {
    if (!filter.startsWith("filter.")) return null;
    const name = filter.slice(7),
      field = definition.fields.find((field) => field.name === name);
    if (createBranchId && name === "branch_id") {
      if (!field?.read_only || field.reference !== "branches") return null;
      continue;
    }
    if (
      !field ||
      field.read_only ||
      ["network_id", "publication_state", "version"].includes(name)
    )
      return null;
    initial[name] = field.logical_type === "B" ? raw === "true" : raw;
  }
  return { initial, ...(createBranchId ? { createBranchId } : {}) };
}

export function referenceCreateScope({
  userId,
  networkId,
  branchId,
  module,
  filters,
}: {
  userId: string;
  networkId: string;
  branchId: string;
  module: string;
  filters: Record<string, string>;
}) {
  return JSON.stringify([
    userId,
    networkId,
    branchId,
    module,
    Object.entries(filters).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  ]);
}

export function clientFromOutcome(outcome: ActionOutcome | undefined): unknown {
  return outcome?.ok === true && outcome.workflow === "WF-01"
    ? outcome.result?.client
    : null;
}

/** A late or out-of-scope create result must never change a different field. */
export function createdReferenceRecord(
  candidate: unknown,
  started: ReferenceCreateContext,
  current: { scope: string; selectedValue: string },
): RecordData | null {
  if (
    started.scope !== current.scope ||
    started.selectedValue !== current.selectedValue ||
    !candidate ||
    typeof candidate !== "object"
  )
    return null;

  const record = candidate as Record<string, unknown>;
  if (
    typeof record.recordID !== "string" ||
    !/^\d+$/.test(record.recordID) ||
    record.module !== started.module ||
    record.network_id !== started.networkId ||
    !Number.isSafeInteger(record.revision)
  )
    return null;

  if (started.module === "visit_categories") {
    if (
      !started.createBranchId ||
      record.branch_id !== started.createBranchId ||
      started.filters["filter.branch_id"] !== started.createBranchId
    )
      return null;
    try {
      referenceIds([record.recordID]);
    } catch {
      return null;
    }
  }

  for (const [filter, expected] of Object.entries(started.filters)) {
    if (!filter.startsWith("filter.")) return null;
    if (String(record[filter.slice(7)]) !== expected) return null;
  }
  return record as RecordData;
}
