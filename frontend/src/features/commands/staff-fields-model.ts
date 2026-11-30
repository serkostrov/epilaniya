import type { Draft } from "./schema-model";

export type StaffBranchDraft = {
  branchId: string;
  validFrom?: string;
  canReceiveVisits?: boolean;
  onlineAvailable?: boolean;
};
export type StaffPositionRole = {
  roleID: string;
  name: string;
  positionId?: string;
  protected?: boolean;
};

/** Selection changes only the chosen branch; existing flags and dates survive. */
export function toggleStaffBranch(
  value: StaffBranchDraft[],
  branchId: string,
  selected: boolean,
) {
  if (!selected) return value.filter((item) => item.branchId !== branchId);
  if (value.some((item) => item.branchId === branchId)) return value;
  return [
    ...value,
    { branchId, canReceiveVisits: false, onlineAvailable: false },
  ];
}

/** A position is bound by the live role's explicit ID, never by a display name. */
export function staffPositionChange(
  value: Draft,
  role: StaffPositionRole,
): Draft {
  if (role.protected)
    throw Error("Эта роль недоступна для назначения сотруднику.");
  const employee = { ...((value.employee as Draft | undefined) ?? {}) };
  if (role.positionId) employee.position_id = role.positionId;
  else delete employee.position_id;
  return {
    ...value,
    accessRoleId: role.roleID,
    employee,
  };
}

export function indefiniteStaffBranches(value: unknown): StaffBranchDraft[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item.branchId === "string")
    .map((item) => ({
      branchId: item.branchId,
      ...(typeof item.validFrom === "string"
        ? { validFrom: item.validFrom }
        : {}),
      ...(typeof item.canReceiveVisits === "boolean"
        ? { canReceiveVisits: item.canReceiveVisits }
        : {}),
      ...(typeof item.onlineAvailable === "boolean"
        ? { onlineAvailable: item.onlineAvailable }
        : {}),
    }));
}
