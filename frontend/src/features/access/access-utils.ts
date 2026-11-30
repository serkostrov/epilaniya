export const ACCESS_WORKFLOW = "WF-29";

export type PermissionValue = "allow" | "inherit" | "deny";

export type AccessPermissions = {
  actions: Record<string, PermissionValue>;
  readableModules: string[];
  editableModules: string[];
  operations: string[];
  allBranches: boolean;
  ownEmployeeOnly: boolean;
  allEmployees: boolean;
};

export type AccessRole = {
  roleID: string;
  handle: string;
  name: string;
  description?: string;
  version: number | string;
  protected: boolean;
  permissions: AccessPermissions;
};

export type AccessUser = {
  userId: string;
  name: string;
  email?: string;
  employeeId?: string;
  roles: string[];
  version: number | string;
};

export type AccessCatalog = {
  actions: Array<{ code: string; label: string; group?: string }>;
  modules: Array<{ handle: string; label: string; editable: boolean }>;
  operations: Array<{ key: string; label: string }>;
};

export type AccessData = {
  roles: AccessRole[];
  users: AccessUser[];
  catalog: AccessCatalog;
};

export type AccessRoleDraft = {
  roleID?: string;
  version?: number | string;
  name: string;
  description: string;
  protected: boolean;
  permissions: AccessPermissions;
};

export type AccessChangeState = "pending" | "applying" | "applied" | "failed";

export type AccessChange = {
  changeId: string;
  state: AccessChangeState;
  result?: unknown;
  error?: unknown;
};

const PERMISSION_VALUES: PermissionValue[] = ["inherit", "allow", "deny"];

function permissionValue(value: unknown): PermissionValue {
  return PERMISSION_VALUES.includes(value as PermissionValue)
    ? (value as PermissionValue)
    : "inherit";
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function emptyPermissions(catalog: AccessCatalog): AccessPermissions {
  return {
    actions: Object.fromEntries(
      catalog.actions.map((action) => [action.code, "inherit"]),
    ),
    readableModules: [],
    editableModules: [],
    operations: [],
    allBranches: false,
    ownEmployeeOnly: false,
    allEmployees: false,
  };
}

export function clonePermissions(
  value: Partial<AccessPermissions> | undefined,
  catalog: AccessCatalog,
): AccessPermissions {
  const actions = Object.fromEntries(
    catalog.actions.map((action) => [
      action.code,
      permissionValue(value?.actions?.[action.code]),
    ]),
  );
  return {
    actions,
    readableModules: stringArray(value?.readableModules),
    editableModules: stringArray(value?.editableModules),
    operations: stringArray(value?.operations),
    allBranches: value?.allBranches === true,
    ownEmployeeOnly: value?.ownEmployeeOnly === true,
    allEmployees: value?.allEmployees === true,
  };
}

export function roleDraft(
  role: AccessRole | undefined,
  catalog: AccessCatalog,
): AccessRoleDraft {
  return {
    roleID: role?.roleID,
    version: role?.version,
    name: role?.name ?? "",
    description: role?.description ?? "",
    protected: role?.protected === true,
    permissions: role
      ? clonePermissions(role.permissions, catalog)
      : emptyPermissions(catalog),
  };
}

export function cyclePermission(value: PermissionValue): PermissionValue {
  const index = PERMISSION_VALUES.indexOf(value);
  return PERMISSION_VALUES[(index + 1) % PERMISSION_VALUES.length];
}

export function toggleString(
  values: string[],
  value: string,
  checked: boolean,
) {
  const next = new Set(values);
  if (checked) next.add(value);
  else next.delete(value);
  return [...next];
}

export function actionCount(
  permissions: AccessPermissions,
  value: PermissionValue,
) {
  return Object.values(permissions.actions).filter((item) => item === value)
    .length;
}

export function accessChange(value: unknown): AccessChange | null {
  if (!value || typeof value !== "object") return null;
  const object = value as Record<string, unknown>;
  const nested =
    object.result && typeof object.result === "object"
      ? (object.result as Record<string, unknown>)
      : undefined;
  const candidate =
    typeof object.changeId === "string" || typeof object.state === "string"
      ? object
      : nested &&
          (typeof nested.changeId === "string" ||
            typeof nested.state === "string")
        ? nested
        : undefined;
  if (!candidate || typeof candidate.changeId !== "string") return null;
  if (
    candidate.state !== "pending" &&
    candidate.state !== "applying" &&
    candidate.state !== "applied" &&
    candidate.state !== "failed"
  )
    return null;
  return {
    changeId: candidate.changeId,
    state: candidate.state,
    result: candidate.result,
    error: candidate.error,
  };
}

export function accessErrorMessage(value: unknown) {
  if (value instanceof Error && value.message) return value.message;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (typeof object.message === "string") return object.message;
    if (typeof object.error === "string") return object.error;
    if (object.error && typeof object.error === "object") {
      const nested = object.error as Record<string, unknown>;
      if (typeof nested.message === "string") return nested.message;
    }
  }
  return "Не удалось сохранить изменения. Повторите запрос.";
}

export function isAccessConflict(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const object = value as Record<string, unknown>;
  const code = typeof object.code === "string" ? object.code : "";
  return object.status === 409 || /(?:VERSION|REVISION|CONFLICT)/i.test(code);
}
