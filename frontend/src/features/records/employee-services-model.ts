import type { ActionOutcome, RecordData, Schema } from "../../lib/types";
import { canonical, type Intent } from "../commands/intent";

export type EmployeeServicesContext = {
  userId: string;
  networkId: string;
  employeeId: string;
  branchId: string;
};

export type EmployeeService = {
  serviceId: string;
  name: string;
  category: string;
  durationMinutes: string;
  priceMinor: string;
  assigned: boolean;
};

export type UnavailableEmployeeService = {
  assignmentId: string;
  serviceId: string;
  name: string | null;
  revision: number;
  reason: string;
};

export type EmployeeServicesSnapshot = {
  networkId: string;
  employeeId: string;
  branchId: string;
  version: string;
  services: EmployeeService[];
  unavailableAssignments: UnavailableEmployeeService[];
};

export type EmployeeServicesRequest = {
  networkId: string;
  mode: "staff_services";
  employeeId: string;
  branchId: string;
  expectedVersion: string;
  serviceIds: string[];
};

export type EmployeeServicesFilter = "all" | "assigned" | "unassigned";
const entityId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
const version = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f\d]{64}$/i.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function employeeServicesContextKey(context: EmployeeServicesContext) {
  return canonical([
    context.userId,
    context.networkId,
    context.employeeId,
    context.branchId,
  ]);
}

export function employeeServicesAccess(schema: Schema) {
  const canRead = [
    "employees",
    "employee_branches",
    "employee_services",
    "services",
    "service_offers",
  ].every(
    (handle) =>
      schema.modules.some((module) => module.handle === handle) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(handle)),
  );
  return {
    canRead,
    canManage:
      canRead &&
      schema.permissions.actions.includes("WF-29") &&
      schema.permissions.operations?.includes("manage_employee_services") ===
        true,
  };
}

/** Branches must have a current assignment, independently of booking eligibility. */
export function currentEmployeeServiceBranches({
  branches,
  assignments,
  networkId,
  employeeId,
  timeZone,
  now = new Date(),
}: {
  branches: RecordData[];
  assignments: RecordData[];
  networkId: string;
  employeeId: string;
  timeZone: string;
  now?: Date;
}) {
  return branches.filter((branch) => {
    if (
      branch.module !== "branches" ||
      branch.network_id !== networkId ||
      branch.active !== true
    )
      return false;
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: String(branch.timezone || timeZone),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    return assignments.some(
      (assignment) =>
        assignment.module === "employee_branches" &&
        assignment.network_id === networkId &&
        assignment.employee_id === employeeId &&
        assignment.branch_id === branch.recordID &&
        assignment.active === true &&
        typeof assignment.valid_from === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(assignment.valid_from) &&
        assignment.valid_from <= today &&
        (!assignment.valid_to ||
          (typeof assignment.valid_to === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(assignment.valid_to) &&
            assignment.valid_to >= today)),
    );
  });
}

export function initialEmployeeServiceBranch(
  branches: RecordData[],
  stored: Intent | null,
  context: Omit<EmployeeServicesContext, "branchId">,
) {
  if (
    stored?.code === "WF-29" &&
    stored.userId === context.userId &&
    stored.networkId === context.networkId &&
    stored.request.mode === "staff_services" &&
    stored.request.employeeId === context.employeeId &&
    branches.some((branch) => branch.recordID === stored.request.branchId)
  )
    return String(stored.request.branchId);
  return branches.length === 1 ? branches[0].recordID : "";
}

export function employeeServicesPath(context: EmployeeServicesContext) {
  return `/v1/employees/${encodeURIComponent(context.employeeId)}/services?${new URLSearchParams({ networkId: context.networkId, branchId: context.branchId })}`;
}

export function validateEmployeeServicesSnapshot(
  value: unknown,
  context: EmployeeServicesContext,
): EmployeeServicesSnapshot {
  const invalid = () => {
    throw new Error(
      "Список услуг не подтверждён. Обновите его перед изменением.",
    );
  };
  if (
    !object(value) ||
    value.networkId !== context.networkId ||
    value.employeeId !== context.employeeId ||
    value.branchId !== context.branchId ||
    !version(value.version) ||
    !Array.isArray(value.services) ||
    !Array.isArray(value.unavailableAssignments)
  )
    return invalid();
  const ids = new Set<string>();
  for (const service of value.services) {
    if (
      !object(service) ||
      !entityId(service.serviceId) ||
      ids.has(service.serviceId) ||
      typeof service.name !== "string" ||
      !service.name.trim() ||
      typeof service.category !== "string" ||
      typeof service.durationMinutes !== "string" ||
      !/^\d+$/.test(service.durationMinutes) ||
      typeof service.priceMinor !== "string" ||
      !/^\d+$/.test(service.priceMinor) ||
      typeof service.assigned !== "boolean"
    )
      return invalid();
    ids.add(service.serviceId);
  }
  const assignmentIds = new Set<string>();
  for (const assignment of value.unavailableAssignments) {
    if (
      !object(assignment) ||
      !entityId(assignment.assignmentId) ||
      assignmentIds.has(assignment.assignmentId) ||
      !entityId(assignment.serviceId) ||
      !(assignment.name === null || typeof assignment.name === "string") ||
      !Number.isSafeInteger(assignment.revision) ||
      Number(assignment.revision) < 1 ||
      typeof assignment.reason !== "string"
    )
      return invalid();
    assignmentIds.add(assignment.assignmentId);
  }
  return value as EmployeeServicesSnapshot;
}

const normalize = (value: string) =>
  value.trim().toLocaleLowerCase("ru").replace(/ё/g, "е");

export function filterEmployeeServices(
  services: EmployeeService[],
  selectedIds: ReadonlySet<string>,
  query: string,
  filter: EmployeeServicesFilter,
) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  return services.filter((service) => {
    if (filter === "assigned" && !selectedIds.has(service.serviceId))
      return false;
    if (filter === "unassigned" && selectedIds.has(service.serviceId))
      return false;
    const text = normalize(`${service.name} ${service.category}`);
    return words.every((word) => text.includes(word));
  });
}

export function groupEmployeeServices(services: EmployeeService[]) {
  const groups = new Map<string, EmployeeService[]>();
  for (const service of services) {
    const category = service.category.trim() || "Без категории";
    const group = groups.get(category) ?? [];
    group.push(service);
    groups.set(category, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "ru"))
    .map(([category, group]) => ({
      category,
      services: group.toSorted((a, b) => a.name.localeCompare(b.name, "ru")),
    }));
}

export function employeeServiceCategoryState(
  visibleServices: EmployeeService[],
  selectedIds: ReadonlySet<string>,
): boolean | "indeterminate" {
  const count = visibleServices.filter((service) =>
    selectedIds.has(service.serviceId),
  ).length;
  return count === 0
    ? false
    : count === visibleServices.length
      ? true
      : "indeterminate";
}

/** A category gesture updates precisely the currently visible services. */
export function toggleEmployeeServiceCategory(
  selectedIds: ReadonlySet<string>,
  visibleServices: EmployeeService[],
  checked: boolean,
) {
  const next = new Set(selectedIds);
  for (const service of visibleServices) {
    if (checked) next.add(service.serviceId);
    else next.delete(service.serviceId);
  }
  return next;
}

export function assignedEmployeeServiceIds(snapshot: EmployeeServicesSnapshot) {
  return snapshot.services
    .filter((service) => service.assigned)
    .map((service) => service.serviceId);
}

export function sameEmployeeServiceIds(
  a: Iterable<string>,
  b: Iterable<string>,
) {
  return (
    canonical([...new Set(a)].sort()) === canonical([...new Set(b)].sort())
  );
}

export function employeeServicesDelta(
  snapshot: EmployeeServicesSnapshot,
  selectedIds: ReadonlySet<string>,
) {
  const original = new Set(assignedEmployeeServiceIds(snapshot));
  return {
    added: [...selectedIds].filter((id) => !original.has(id)).length,
    removed: [...original].filter((id) => !selectedIds.has(id)).length,
  };
}

export function validEmployeeServicesRequest(
  value: Record<string, unknown>,
): value is EmployeeServicesRequest {
  return (
    Object.keys(value).every((key) =>
      [
        "networkId",
        "mode",
        "employeeId",
        "branchId",
        "expectedVersion",
        "serviceIds",
      ].includes(key),
    ) &&
    value.mode === "staff_services" &&
    entityId(value.networkId) &&
    entityId(value.employeeId) &&
    entityId(value.branchId) &&
    version(value.expectedVersion) &&
    Array.isArray(value.serviceIds) &&
    value.serviceIds.every(entityId) &&
    new Set(value.serviceIds).size === value.serviceIds.length
  );
}

export function employeeServicesIntentMatches(
  intent: Intent,
  context: EmployeeServicesContext,
) {
  return (
    intent.code === "WF-29" &&
    intent.userId === context.userId &&
    intent.networkId === context.networkId &&
    validEmployeeServicesRequest(intent.request) &&
    intent.request.networkId === context.networkId &&
    intent.request.employeeId === context.employeeId &&
    intent.request.branchId === context.branchId
  );
}

export function buildEmployeeServicesRequest(
  context: EmployeeServicesContext,
  snapshot: EmployeeServicesSnapshot,
  selectedIds: ReadonlySet<string>,
): EmployeeServicesRequest {
  validateEmployeeServicesSnapshot(snapshot, context);
  const allowed = new Set(
    snapshot.services.map((service) => service.serviceId),
  );
  if ([...selectedIds].some((id) => !allowed.has(id)))
    throw new Error(
      "Каталог изменился. Обновите список и выберите услуги снова.",
    );
  const request: EmployeeServicesRequest = {
    networkId: context.networkId,
    mode: "staff_services",
    employeeId: context.employeeId,
    branchId: context.branchId,
    expectedVersion: snapshot.version,
    serviceIds: [...selectedIds].sort(),
  };
  if (!validEmployeeServicesRequest(request))
    throw new Error("Выберите сотрудника и действующий филиал.");
  return request;
}

export function confirmedEmployeeServicesOutcome(
  outcome: ActionOutcome,
  request: EmployeeServicesRequest,
) {
  const result = outcome.result;
  return (
    outcome.ok === true &&
    outcome.workflow === "WF-29" &&
    entityId(outcome.operationId) &&
    result?.employeeId === request.employeeId &&
    result?.branchId === request.branchId &&
    Array.isArray(result.assignedServiceIds) &&
    result.assignedServiceIds.every(entityId) &&
    new Set(result.assignedServiceIds).size ===
      result.assignedServiceIds.length &&
    sameEmployeeServiceIds(result.assignedServiceIds, request.serviceIds) &&
    Number.isSafeInteger(result.added) &&
    Number(result.added) >= 0 &&
    Number.isSafeInteger(result.removed) &&
    Number(result.removed) >= 0 &&
    version(result.version)
  );
}
