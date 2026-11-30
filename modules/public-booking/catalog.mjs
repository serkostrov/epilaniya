import { indexPublicCatalog, indexSlotSnapshot } from "./read-index.mjs";
import { requireThat } from "../domain/errors.mjs";
import { selectPolicy } from "../domain/operations/policies.mjs";
import { parseMapPoint } from "./maps.mjs";
import { parseOpeningHours, withinOpeningHours } from "../domain/visits/branch-hours.mjs";
import { incompleteVisitSnapshot, incompleteVisitBlocks } from "../domain/visits/incomplete-visit-slots.mjs";
const CATALOG_LIMIT = 10000;
const RESOURCE_LIMIT = 1000;
const SCHEDULE_LIMIT = 10000;
function boundedRows(rows, limit, code) {
  requireThat(
    Array.isArray(rows) && rows.length <= limit,
    code,
    "Онлайн-запись временно недоступна",
    503,
  );
  return rows;
}
function checkScheduleSnapshot([intervals, assignments, locks]) {
  requireThat(
    intervals.length <= SCHEDULE_LIMIT &&
      assignments.length <= SCHEDULE_LIMIT &&
      Array.isArray(locks.rows) && locks.rows.length <= SCHEDULE_LIMIT,
    "WIDGET_SCHEDULE_LIMIT",
    "Онлайн-запись временно недоступна",
    503,
  );
}
export async function catalog(tx, config) {
  const [branches, employees, assignments, services, offers, skills] =
    await Promise.all(
      [
        "branches",
        "employees",
        "employee_branches",
        "services",
        "service_offers",
        "employee_services",
      ].map((h) => tx.list(h, { limit: CATALOG_LIMIT + 1 })),
    );
  for (const rows of [branches, employees, assignments, services, offers, skills])
    boundedRows(rows, CATALOG_LIMIT, "WIDGET_CATALOG_LIMIT");
  const { activeBranches, publicEmployees, publicServices } = indexPublicCatalog({ branches, employees, assignments, services, offers, skills }, config);
  return {
    branches: activeBranches.map((b) => ({
      id: b.recordID,
      name: b.name,
      address: b.address,
      timezone: b.timezone,
      openingHours: parseOpeningHours(b.opening_hours_json),
      mapUrl: config.maps?.[b.recordID] ?? null,
      mapPoint: parseMapPoint(config.mapPoints?.[b.recordID]),
    })),
    employees: publicEmployees,
    services: publicServices,
  };
}
export async function planSelection(tx, config, r) {
  requireThat(
    config.branchIds.includes(r.branchId) &&
      r.serviceIds.every((id) => config.serviceIds.includes(id)),
    "PUBLIC_SELECTION_FORBIDDEN",
    "Выбор недоступен в этом виджете",
    403,
  );
  const data = await catalog(tx, config),
    branch = data.branches.find((b) => b.id === r.branchId);
  requireThat(branch, "BRANCH_INACTIVE", "Филиал недоступен");
  requireThat(branch.openingHours, "BRANCH_HOURS_NOT_CONFIGURED", "Настройте часы работы филиала для онлайн-записи", 503);
  const items = r.serviceIds.map((id) => {
    const s = data.services.find(
      (s) => s.id === id && s.branchId === r.branchId,
    );
    requireThat(s, "SERVICE_NOT_ONLINE", "Услуга недоступна для онлайн-записи");
    return s;
  });
  const employees = data.employees
    .filter(
      (e) =>
        e.branchIds.includes(r.branchId) &&
        r.serviceIds.every((id) => e.serviceIds.includes(id)) &&
        (!r.employeeId || e.id === r.employeeId),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  requireThat(
    employees.length,
    "EMPLOYEE_SERVICE_FORBIDDEN",
    "Нет специалиста для выбранных услуг",
  );
  const policy = await selectPolicy(tx, "booking_policies", {
    id: config.policyIds?.[r.branchId],
    branchId: r.branchId,
  });
  let duration = policy.sum_service_duration_default
    ? items.reduce((n, i) => n + i.durationMinutes, 0)
    : Math.max(...items.map((i) => i.durationMinutes));
  if (!policy.sum_service_duration_default) {
    const rule = policy.non_summed_duration_rule_json;
    requireThat(
      ["max", "fixed"].includes(rule?.mode),
      "DURATION_RULE_REQUIRED",
      "Не настроена длительность записи",
    );
    if (rule.mode === "fixed") duration = Number(rule.minutes);
  }
  requireThat(
    Number.isInteger(duration) && duration > 0 && duration <= 1440,
    "INVALID_DURATION",
    "Недоступная длительность",
  );
  const resources = boundedRows(
    await tx.list("resources", {
      where: { branch_id: r.branchId, active: "true" },
      limit: RESOURCE_LIMIT + 1,
    }),
    RESOURCE_LIMIT,
    "WIDGET_CATALOG_LIMIT",
  );
  const choices = [];
  for (const serviceId of r.serviceIds) {
    const s = await tx.get("services", serviceId);
    const allowed = s.requires_resource
      ? resources
          .filter((res) => s.resource_type_ids?.includes(res.type_id))
          .map((res) => res.recordID)
      : [null];
    requireThat(allowed.length, "RESOURCE_REQUIRED", "Нет доступного аппарата");
    choices.push({ serviceId, allowed });
  }
  // Bounded deterministic assignments; do not expose resource identifiers publicly.
  let combinations = [[]];
  for (const choice of choices) {
    requireThat(
      combinations.length * choice.allowed.length <= 64,
      "WIDGET_CAPACITY",
      "Уточните набор услуг для онлайн-записи",
      422,
    );
    combinations = combinations.flatMap((c) =>
      choice.allowed.map((resourceId) => [
        ...c,
        {
          serviceId: choice.serviceId,
          ...(resourceId ? { resourceId } : {}),
          quantity: "1",
        },
      ]),
    );
  }
  return {
    branch,
    items,
    employees,
    policy,
    duration,
    combinations,
    totalMinor: items.reduce((n, i) => n + BigInt(i.priceMinor), 0n).toString(),
  };
}
export async function slotCandidates(tx, plan, start, snapshot, prepared) {
  const end = new Date(Date.parse(start) + plan.duration * 60000).toISOString();
  if (!withinOpeningHours(plan.branch.openingHours, plan.branch.timezone, start, end)) return [];
  const day = prepared?.day ?? new Intl.DateTimeFormat("en-CA", {
    timeZone: plan.branch.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(start));
  const [intervals, assignments, locks, incomplete] =
    snapshot ??
    (await Promise.all([
      tx.list("work_intervals", {
        where: { branch_id: plan.branch.id },
        limit: SCHEDULE_LIMIT + 1,
      }),
      tx.list("employee_branches", {
        where: { branch_id: plan.branch.id, active: "true" },
        limit: SCHEDULE_LIMIT + 1,
      }),
      tx.query(
        "SELECT resource_key, starts_at, ends_at FROM epilaniya_slot_locks WHERE network_id=$1 AND tstzrange(starts_at,ends_at,'[)') && tstzrange($2,$3,'[)') AND (hold_expires_at IS NULL OR hold_expires_at>now()) LIMIT 10001",
        [tx.networkId, start, end],
      ),
      incompleteVisitSnapshot(tx, {branchId: plan.branch.id, employeeIds: plan.employees.map(e=>e.id), resourceIds:[...new Set(plan.combinations.flat().map(i=>i.resourceId).filter(Boolean))], from:start, to:end}),
    ]));
  checkScheduleSnapshot([intervals, assignments, locks]);
  const index = prepared?.index ?? indexSlotSnapshot([intervals, assignments, locks]);
  const available = (field, id) => index.available(field, id, start, end);
  const candidates = [];
  for (const employee of plan.employees) {
    if (
      !index.assigned(employee.id, day) ||
      !available("employee_id", employee.id)
    )
      continue;
    for (const items of plan.combinations)
      if (
        items.every(
          (i) => !i.resourceId || available("resource_id", i.resourceId),
        ) && !incomplete?.visits.some(visit=>incompleteVisitBlocks(visit,incomplete.states.get(visit.state_id),{branchId:plan.branch.id,employeeId:employee.id,resourceIds:items.map(i=>i.resourceId).filter(Boolean),from:start,to:end,timeZone:incomplete.timeZones.get(visit.branch_id)}))
      )
        candidates.push({ employeeId: employee.id, items });
  }
  return candidates;
}
export async function slots(tx, config, r) {
  const plan = await planSelection(tx, config, r);
  const now = Date.now(),
    out = [];
  const base = Date.parse(r.date + "T00:00:00Z");
  requireThat(
    Math.abs(base - now) <
      Math.min(Number(plan.policy.booking_horizon_days) + 2, 367) * 86400000,
    "BOOKING_HORIZON",
    "Дата вне периода записи",
  );
  // UTC range covers every time zone; compare local date and local slot step.
  const snapshot = await Promise.all([
    tx.list("work_intervals", {
      where: { branch_id: plan.branch.id },
      limit: SCHEDULE_LIMIT + 1,
    }),
    tx.list("employee_branches", {
      where: { branch_id: plan.branch.id, active: "true" },
      limit: SCHEDULE_LIMIT + 1,
    }),
    tx.query(
      "SELECT resource_key, starts_at, ends_at FROM epilaniya_slot_locks WHERE network_id=$1 AND starts_at<$3 AND ends_at>$2 AND (hold_expires_at IS NULL OR hold_expires_at>now()) LIMIT 10001",
      [
        tx.networkId,
        new Date(base - 14 * 3600000).toISOString(),
        new Date(base + 60 * 3600000).toISOString(),
      ],
    ),
    incompleteVisitSnapshot(tx, {branchId:plan.branch.id, employeeIds:plan.employees.map(e=>e.id), resourceIds:[...new Set(plan.combinations.flat().map(i=>i.resourceId).filter(Boolean))], from:new Date(base-14*3600000).toISOString(),to:new Date(base+60*3600000).toISOString()}),
  ]);
  checkScheduleSnapshot(snapshot);
  const prepared = { day: r.date, index: indexSlotSnapshot(snapshot) };
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: plan.branch.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (let t = base - 14 * 3600000; t < base + 36 * 3600000; t += 60000) {
    const p = Object.fromEntries(
      formatter.formatToParts(t).map((x) => [x.type, x.value]),
    );
    if (
      `${p.year}-${p.month}-${p.day}` !== r.date ||
      (Number(p.hour) * 60 + Number(p.minute)) %
        Number(plan.policy.slot_step_minutes) !==
        0 ||
      t - now < Number(plan.policy.minimum_notice_minutes) * 60000 ||
      t - now > Number(plan.policy.booking_horizon_days) * 86400000
    )
      continue;
    const start = new Date(t).toISOString();
    if ((await slotCandidates(tx, plan, start, snapshot, prepared)).length)
      out.push({ startsAt: start, label: `${p.hour}:${p.minute}` });
  }
  return {
    slots: out,
    durationMinutes: plan.duration,
    totalMinor: plan.totalMinor,
    slotStepMinutes: Number(plan.policy.slot_step_minutes),
    openingHours: plan.branch.openingHours,
  };
}
