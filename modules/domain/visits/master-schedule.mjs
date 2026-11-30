import { hasRole, requireBranch } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { identifier } from '../store.mjs';

function bound(value, name) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value), 'INVALID_DATE_RANGE', 'Укажите время с часовым поясом', 422, { field: name });
  const date = new Date(value);
  requireThat(Number.isFinite(date.getTime()), 'INVALID_DATE_RANGE', 'Некорректная дата', 422, { field: name });
  return date;
}

/** A deliberately small projection of appointments belonging to the signed-in master. */
function requireMaster(actor) {
  requireThat(hasRole(actor, 'master') && actor.access?.ownEmployeeOnly === true && actor.access?.allEmployees !== true && actor.employeeId, 'ROLE_FORBIDDEN', 'Нет доступа к расписанию мастера', 403);
}

export async function readMasterScheduleContext(tx, actor) {
  requireMaster(actor);
  const records = [];
  for (const branchId of [...new Set(actor.branches)]) {
    const branch = await tx.get('branches', branchId);
    requireThat(branch.network_id === actor.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
    records.push({ recordID: branch.recordID, module: 'branches', name: branch.name, timezone: branch.timezone });
  }
  return { records, total: records.length, offset: 0, limit: records.length };
}

export async function readMasterSchedule(tx, actor, { branchId, from, to }) {
  requireMaster(actor);
  requireThat(/^\d+$/.test(String(branchId ?? '')), 'BRANCH_REQUIRED', 'Укажите филиал', 422);
  requireBranch(actor, String(branchId));
  const start = bound(from, 'from'), end = bound(to, 'to');
  requireThat(end > start && end.getTime() - start.getTime() <= 8 * 86400000, 'INVALID_DATE_RANGE', 'Выберите не более восьми дней', 422);

  const visits = tx.module('visits'), clients = tx.module('clients');
  const result = await tx.query(`SELECT v.id::text AS id,
      v."values"->'branch_id'->>0 AS "branchId",
      v."values"->'starts_at'->>0 AS "startsAt",
      v."values"->'ends_at'->>0 AS "endsAt",
      COALESCE(NULLIF(c."values"->'full_name'->>0, ''), 'Клиент') AS "clientName"
    FROM ${identifier(visits.table)} v
    LEFT JOIN ${identifier(clients.table)} c ON c.id::text=v."values"->'client_id'->>0
      AND c.rel_module=$6 AND c.rel_namespace=$7 AND c.deleted_at IS NULL
      AND c."values"->'network_id'->>0=$1
    WHERE v.rel_module=$5 AND v.rel_namespace=$7 AND v.deleted_at IS NULL
      AND v."values"->'network_id'->>0=$1
      AND v."values"->'branch_id'->>0=$2
      AND v."values"->'employee_id'->>0=$3
      AND (v."values"->'ends_at'->>0)::timestamptz>$4::timestamptz
      AND (v."values"->'starts_at'->>0)::timestamptz<$8::timestamptz
    ORDER BY (v."values"->'starts_at'->>0)::timestamptz, v.id
    LIMIT 501`, [actor.networkId, String(branchId), actor.employeeId, start.toISOString(), String(visits.moduleID), String(clients.moduleID), String(tx.registry.namespaceID), end.toISOString()]);
  requireThat(result.rows.length <= 500, 'RESULT_TOO_LARGE', 'Уточните период расписания', 422);

  const ids = result.rows.map(row => row.id);
  const items = tx.module('visit_items'), services = tx.module('services');
  const serviceRows = ids.length ? await tx.query(`SELECT i."values"->'visit_id'->>0 AS "visitId",
      string_agg(s."values"->'name'->>0, ', ' ORDER BY (i."values"->'line_number'->>0)::integer) AS names
    FROM ${identifier(items.table)} i
    JOIN ${identifier(services.table)} s ON s.id::text=i."values"->'service_id'->>0
      AND s.rel_module=$3 AND s.rel_namespace=$4 AND s.deleted_at IS NULL
      AND s."values"->'network_id'->>0=$1
    WHERE i.rel_module=$2 AND i.rel_namespace=$4 AND i.deleted_at IS NULL
      AND i."values"->'network_id'->>0=$1
      AND i."values"->'visit_id'->>0=ANY($5::text[])
    GROUP BY i."values"->'visit_id'->>0`, [actor.networkId, String(items.moduleID), String(services.moduleID), String(tx.registry.namespaceID), ids]) : { rows: [] };
  const names = new Map(serviceRows.rows.map(row => [row.visitId, row.names]));
  const appointments = result.rows.map(row => ({
    id: row.id,
    branchId: row.branchId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    clientName: row.clientName,
    services: names.get(row.id) ?? '',
  }));

  const employee = await tx.get('employees', actor.employeeId);
  const employeeName = String(employee.full_name ?? '').trim().replace(/\s+/g, ' ');
  const [surname, given] = employeeName.split(' ');
  if (surname && given) {
    const employees = tx.module('employees');
    const peers = await tx.query(`SELECT "values"->'full_name'->>0 AS name FROM ${identifier(employees.table)}
      WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3`,
      [String(employees.moduleID), String(tx.registry.namespaceID), actor.networkId]);
    const pair = `${surname} ${given}`.toLocaleLowerCase('ru-RU');
    const matchingPeers = peers.rows.filter(row => String(row.name ?? '').trim().replace(/\s+/g, ' ').split(' ').slice(0, 2).join(' ').toLocaleLowerCase('ru-RU') === pair);
    if (matchingPeers.length === 1) {
      const branch = await tx.get('branches', String(branchId));
      const localDate = date => {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: branch.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(part => [part.type, part.value]));
        return `${parts.year}-${parts.month}-${parts.day}`;
      };
      const archive = tx.module('legacy_visits');
      const sourceNames = [`${surname} ${given}`, `${given} ${surname}`];
      const legacy = await tx.query(`SELECT id::text AS id,
          "values"->'starts_at_local'->>0 AS "startsAt",
          COALESCE(NULLIF("values"->'client_name'->>0, ''), 'Клиент') AS "clientName",
          "values"->'services_json'->>0 AS services
        FROM ${identifier(archive.table)}
        WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL
          AND "values"->'network_id'->>0=$3 AND "values"->'branch_id'->>0=$4
          AND "values"->'visit_date_local'->>0 >= $5 AND "values"->'visit_date_local'->>0 < $6
          AND btrim("values"->'employee_name'->>0)=ANY($7::text[])
          AND "values"->'status'->>0 IN ('Ожидание клиента', 'Клиент подтвердил')
        ORDER BY "values"->'starts_at_local'->>0, id LIMIT 501`,
      [String(archive.moduleID), String(tx.registry.namespaceID), actor.networkId, String(branchId), localDate(start), localDate(end), sourceNames]);
      requireThat(legacy.rows.length <= 500, 'RESULT_TOO_LARGE', 'Уточните период расписания', 422);
      for (const row of legacy.rows) {
        let lines;
        try { lines = JSON.parse(row.services ?? '[]'); } catch { lines = []; }
        appointments.push({ id: row.id, branchId: String(branchId), startsAt: row.startsAt, endsAt: null,
          clientName: row.clientName, services: Array.isArray(lines) ? lines.map(line => line?.service_name).filter(Boolean).join(', ') : '', source: 'yclients' });
      }
    }
  }
  return { appointments };
}
