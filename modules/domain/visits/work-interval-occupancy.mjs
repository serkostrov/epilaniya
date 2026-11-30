import { requireThat } from "../errors.mjs";
import { identifier } from "../store.mjs";

/** Caller holds visit-day-integrity before the subject slot lock. Never invent imported end times. */
export async function requireUnoccupiedWorkIntervals(tx, {
  branchId, employeeId, resourceId, ranges,
  message = "Сначала перенесите записи из изменяемого интервала",
}) {
  const from = new Date(Math.min(...ranges.map((range) => Date.parse(range.starts_at)))).toISOString();
  const to = new Date(Math.max(...ranges.map((range) => Date.parse(range.ends_at)))).toISOString();
  const branch = await tx.get("branches", branchId);
  const visits = tx.module("visits"), states = tx.module("lifecycle_states");
  const resourceMatch = resourceId ? `(v."values"->'resource_id'->>0=$9 OR EXISTS (
    SELECT 1 FROM ${identifier(tx.module("visit_items").table)} i
    WHERE i.rel_module=$11 AND i.rel_namespace=$5 AND i.deleted_at IS NULL
    AND i."values"->'network_id'->>0=$1 AND i."values"->'visit_id'->>0=v.id::text
    AND i."values"->'resource_id'->>0=$9))` : "false";
  const targetMatch = employeeId ? `v."values"->'employee_id'->>0=$9` : resourceMatch;
  const result = await tx.query(`SELECT v."values"->'employee_id'->>0 AS employee_id,
    v."values"->'resource_id'->>0 AS resource_id,v."values"->'branch_id'->>0 AS branch_id,
    v."values"->'starts_at'->>0 AS starts_at,v."values"->'ends_at'->>0 AS ends_at,
    ${resourceMatch} AS resource_match
    FROM ${identifier(visits.table)} v JOIN ${identifier(states.table)} s
    ON s.id::text=v."values"->'state_id'->>0 AND s.rel_module=$4 AND s.rel_namespace=$5
    AND s.deleted_at IS NULL AND s."values"->'network_id'->>0=$1
    WHERE v.rel_module=$3 AND v.rel_namespace=$5 AND v.deleted_at IS NULL
    AND v."values"->'network_id'->>0=$1 AND s."values"->'occupies_slot'->>0 IN ('true','1')
    AND (${targetMatch} OR (v."values"->'branch_id'->>0=$2 AND NULLIF(v."values"->'employee_id'->>0,'') IS NULL))
    AND ((NULLIF(v."values"->'ends_at'->>0,'')::timestamptz > $6::timestamptz
      AND (v."values"->'starts_at'->>0)::timestamptz < $7::timestamptz)
      OR (NULLIF(v."values"->'ends_at'->>0,'') IS NULL
        AND (v."values"->'starts_at'->>0)::timestamptz >= $8::timestamptz
        AND (v."values"->'starts_at'->>0)::timestamptz < $10::timestamptz))
    LIMIT 10001`, [tx.networkId, branchId, visits.moduleID, states.moduleID,
    tx.registry.namespaceID, from, to, new Date(Date.parse(from) - 2 * 86400000).toISOString(),
    employeeId || resourceId, new Date(Date.parse(to) + 2 * 86400000).toISOString(), ...(resourceId ? [tx.module("visit_items").moduleID] : [])]);
  requireThat(result.rows.length <= 10000, "SCHEDULE_VISIT_LIMIT", "Не удалось полностью проверить записи. Уменьшите период.", 503);
  const day = (value) => new Intl.DateTimeFormat("en-CA", {
    timeZone: branch.timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(value));
  for (const range of ranges) {
    const locked = await tx.query("SELECT 1 FROM epilaniya_slot_locks WHERE network_id=$1 AND resource_key=$2 AND tstzrange(starts_at,ends_at,'[)') && tstzrange($3,$4,'[)') AND (hold_expires_at IS NULL OR hold_expires_at>now()) LIMIT 1",
      [tx.networkId, employeeId ? `employee:${employeeId}` : `resource:${resourceId}`, range.starts_at, range.ends_at]);
    const occupied = result.rows.some((visit) => {
      const unassigned = !visit.employee_id && (!visit.branch_id || visit.branch_id === branchId);
      const matches = employeeId ? visit.employee_id === employeeId || unassigned
        : visit.resource_id === resourceId || visit.resource_match === true || (unassigned && !visit.resource_id);
      if (!matches || !visit.starts_at) return false;
      if (visit.ends_at) return Date.parse(visit.starts_at) < Date.parse(range.ends_at) && Date.parse(visit.ends_at) > Date.parse(range.starts_at);
      return day(visit.starts_at) >= day(range.starts_at) && day(visit.starts_at) <= day(new Date(Date.parse(range.ends_at) - 1));
    });
    requireThat(!locked.rowCount && !occupied, "INTERVAL_HAS_BOOKINGS", message, 409, {
      range: { startsAt: range.starts_at, endsAt: range.ends_at },
    });
  }
}
