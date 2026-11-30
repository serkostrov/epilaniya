import { acceptsOnlineVisits } from "../domain/visits/employee-booking.mjs";

/** Request-local indexes only. Never cache live catalog permissions or occupied slots. */
export function indexPublicCatalog(
  { branches, employees, assignments, services, offers, skills },
  config,
) {
  const branchIds = new Set(config.branchIds),
    serviceIds = new Set(config.serviceIds);
  const activeBranches = branches.filter(
    (branch) => branch.active && branchIds.has(branch.recordID),
  );
  const availableBranches = new Set(
    activeBranches.map((branch) => branch.recordID),
  );
  const activeServices = new Map(
    services
      .filter((service) => service.active && serviceIds.has(service.recordID))
      .map((service) => [service.recordID, service]),
  );
  const online = offers.filter(
    (offer) =>
      offer.active &&
      offer.online_available &&
      availableBranches.has(offer.branch_id) &&
      serviceIds.has(offer.service_id),
  );
  const onlineKeys = new Set(
    online.map((offer) => `${offer.branch_id}:${offer.service_id}`),
  );
  const branchesByEmployee = new Map();
  for (const assignment of assignments) {
    if (
      !assignment.active ||
      !acceptsOnlineVisits(assignment) ||
      !availableBranches.has(assignment.branch_id)
    )
      continue;
    if (!branchesByEmployee.has(assignment.employee_id))
      branchesByEmployee.set(assignment.employee_id, new Set());
    branchesByEmployee.get(assignment.employee_id).add(assignment.branch_id);
  }
  const skillsByEmployeeBranch = new Map();
  for (const skill of skills) {
    if (
      !skill.active ||
      !activeServices.has(skill.service_id) ||
      !onlineKeys.has(`${skill.branch_id}:${skill.service_id}`)
    )
      continue;
    const key = `${skill.employee_id}:${skill.branch_id}`;
    if (!skillsByEmployeeBranch.has(key))
      skillsByEmployeeBranch.set(key, new Set());
    skillsByEmployeeBranch.get(key).add(skill.service_id);
  }
  const publicEmployees = [],
    staffedOffers = new Set();
  for (const employee of employees) {
    if (employee.status !== "active") continue;
    for (const branchId of branchesByEmployee.get(employee.recordID) ?? []) {
      const ids = [
        ...(skillsByEmployeeBranch.get(`${employee.recordID}:${branchId}`) ??
          []),
      ];
      if (!ids.length) continue;
      publicEmployees.push({
        id: employee.recordID,
        name: employee.full_name,
        branchIds: [branchId],
        serviceIds: ids,
      });
      for (const id of ids) staffedOffers.add(`${branchId}:${id}`);
    }
  }
  const offersByService = new Map();
  for (const offer of online) {
    if (!staffedOffers.has(`${offer.branch_id}:${offer.service_id}`)) continue;
    if (!offersByService.has(offer.service_id))
      offersByService.set(offer.service_id, []);
    offersByService.get(offer.service_id).push(offer);
  }
  const publicServices = [];
  for (const service of services) {
    if (!activeServices.has(service.recordID)) continue;
    for (const offer of offersByService.get(service.recordID) ?? [])
      publicServices.push({
        id: service.recordID,
        branchId: offer.branch_id,
        name: service.name,
        category: service.category ?? "Услуги",
        priceMinor: String(offer.price_minor ?? service.base_price_minor),
        durationMinutes: Number(
          offer.duration_minutes ?? service.duration_minutes,
        ),
      });
  }
  return { activeBranches, publicEmployees, publicServices };
}

export function indexSlotSnapshot([intervals, assignments, locks]) {
  const intervalsByOwner = new Map(),
    locksByOwner = new Map(),
    assignmentsByEmployee = new Map();
  for (const interval of intervals)
    for (const field of ["employee_id", "resource_id"]) {
      if (!interval[field]) continue;
      const key = `${field}:${interval[field]}`;
      if (!intervalsByOwner.has(key)) intervalsByOwner.set(key, []);
      intervalsByOwner
        .get(key)
        .push({
          kind: interval.kind,
          startsAt: Date.parse(interval.starts_at),
          endsAt: Date.parse(interval.ends_at),
        });
    }
  for (const lock of locks.rows) {
    if (!locksByOwner.has(lock.resource_key))
      locksByOwner.set(lock.resource_key, []);
    locksByOwner
      .get(lock.resource_key)
      .push({
        startsAt: new Date(lock.starts_at).getTime(),
        endsAt: new Date(lock.ends_at).getTime(),
      });
  }
  for (const assignment of assignments) {
    if (!assignmentsByEmployee.has(assignment.employee_id))
      assignmentsByEmployee.set(assignment.employee_id, []);
    assignmentsByEmployee.get(assignment.employee_id).push(assignment);
  }
  return {
    assigned(employeeId, date) {
      return (assignmentsByEmployee.get(employeeId) ?? []).some(
        (assignment) =>
          acceptsOnlineVisits(assignment) &&
          assignment.valid_from <= date &&
          (!assignment.valid_to || assignment.valid_to >= date),
      );
    },
    available(field, id, start, end) {
      const startTime = Date.parse(start),
        endTime = Date.parse(end);
      const relevant = intervalsByOwner.get(`${field}:${id}`) ?? [];
      const busy =
        locksByOwner.get(
          `${field === "employee_id" ? "employee" : "resource"}:${id}`,
        ) ?? [];
      return (
        relevant.some(
          (interval) =>
            interval.kind === "work" &&
            interval.startsAt <= startTime &&
            interval.endsAt >= endTime,
        ) &&
        !relevant.some(
          (interval) =>
            interval.kind !== "work" &&
            interval.startsAt < endTime &&
            interval.endsAt > startTime,
        ) &&
        !busy.some((lock) => lock.startsAt < endTime && lock.endsAt > startTime)
      );
    },
  };
}
