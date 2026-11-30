import {actorContext, readPolicy} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {DomainError, requireThat} from '../errors.mjs';
import {identifier} from '../store.mjs';
import {formatPayrollPreview, readCurrentPayrollPreview} from './payroll-crm-preview.mjs';
import {payrollProjectionRegistry} from './payroll-projection-tracking.mjs';
import {previewCrmPayroll} from '../reporting/reporting.mjs';

export function payrollMonth(date) {
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T00:00:00Z') : null;
  requireThat(day && Number.isFinite(day.getTime()) && day.toISOString().slice(0,10) === date && date.slice(0,4) !== '0000',
    'INVALID_DATE_RANGE', 'Укажите календарную дату', 422);
  const nextMonth = new Date(day);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 0);
  return {from: date.slice(0,7) + '-01', to: nextMonth.toISOString().slice(0,10)};
}

function groupAmount(map, line, workDate) {
  const {employee_id, branch_id, amount_minor, parameters_snapshot_json: snapshot} = line;
  const key = JSON.stringify([branch_id, employee_id, workDate]);
  const value = map.get(key) ?? {
    employee_id, branch_id, work_date: workDate, amount_minor: 0n, from_crm: false, from_yclients: false,
  };
  value.amount_minor += BigInt(amount_minor);
  if (!snapshot?.noFact) {
    if (['yclients_paid_visit','yclients_prepaid_package'].includes(snapshot?.sourceProvenance)) value.from_yclients = true;
    else value.from_crm = true;
  }
  map.set(key, value);
}

/** Preserve service-level explanations, and use only additive lines for the daily sums. */
export function projectPayrollMonth(plan, period) {
  const daily = new Map(), periodComponents = new Map(), accruals = [];
  const issues = (plan.issues ?? []).map(({code, message, branchId, employeeId, workDate, day, coverageOnly}) =>
    ({code, message, branchId, employeeId, workDate: workDate ?? day, ...(coverageOnly?{coverageOnly}: {})}));
  const blocked = new Set(issues.map(issue => JSON.stringify([issue.branchId, issue.employeeId])));
  for (const line of plan.lines) {
    const snapshot = line.parameters_snapshot_json;
    if (snapshot?.noFact && blocked.has(JSON.stringify([line.branch_id,line.employee_id]))) continue;
    const day = snapshot?.workDate;
    requireThat(!day || (day >= period.from && day <= period.to), 'PAYROLL_PROJECTION_DATE_INVALID', 'Начисление вне расчётного месяца', 409);
    groupAmount(day ? daily : periodComponents, line, day ?? null);
    if (day && snapshot.calculation?.kind === 'service') {
      const {calculation, fact, scheme, assignment, reversal, sources} = snapshot;
      accruals.push({
        work_date: day, branch_id: line.branch_id, employee_id: line.employee_id,
        source_key: calculation.sourceKey, amount_minor: line.amount_minor, base_minor: line.base_minor,
        calculation: {
          servicePriceCommission: snapshot.servicePriceCommission,
          priceAfterDiscountMinor: snapshot.priceAfterDiscountMinor,
          paymentCoverage: snapshot.paymentCoverage,
          bonusCommissionPolicy: snapshot.bonusCommissionPolicy,
          fact: fact && Object.fromEntries(['grossMinor','discountMinor','retailGrossMinor','packageMinor','certificateMinor','bonusServiceBaseMinor']
            .filter(key => Object.hasOwn(fact,key)).map(key => [key,fact[key]])),
          calculation, schemeId: scheme?.recordID, schemeVersion: scheme?.version,
          assignmentId: assignment?.recordID, sourceProvenance: snapshot.sourceProvenance,
          reversalOf: reversal?.originalSourceKey, sources: sources?.map(({entity,id})=>({entity,id})),
        },
      });
    }
  }
  const rows = map => [...map.values()].map(row => ({...row, amount_minor: row.amount_minor.toString()}));
  return {daily: rows(daily), periodComponents: rows(periodComponents), accruals, issues};
}

const name = suffix => 'public.epilaniya_payroll_' + suffix;
// An XID allocated before the worker snapshot may commit after it. Check
// snapshot visibility rather than comparing a sequence or a max committed XID.
const currentSnapshot = `m.source_snapshot IS NOT NULL AND transaction_timestamp()>=m.calculated_at
  AND (m.valid_until IS NULL OR transaction_timestamp()<m.valid_until)
  AND NOT EXISTS (
    SELECT 1 FROM ${name('source_changes')} c WHERE c.network_id=m.network_id
      AND c.change_xid>=pg_snapshot_xmin(m.source_snapshot)
      AND NOT pg_visible_in_snapshot(c.change_xid,m.source_snapshot)
  )`;

async function projectionStatus(tx, monthStart) {
  return (await tx.query(`SELECT m.issues,m.calculated_at,m.has_period_components,r.registry_hash,(${currentSnapshot}) AS fresh
    FROM ${name('month_projection')} m JOIN ${name('source_tracking')} r USING(network_id)
    WHERE m.network_id=$1 AND m.month_start=$2`, [tx.networkId,monthStart])).rows[0];
}

async function nextPaymentBoundary(tx, asOf) {
  const bonus = await tx.query(`SELECT min(effective_at) AS boundary FROM public.epilaniya_bonus_allocations
    WHERE network_id=$1 AND effective_at>$2::timestamptz`, [tx.networkId,new Date(asOf)]);
  let next = bonus.rows[0].boundary;
  for (const handle of ['payment_allocations','certificate_allocations']) {
    const {table,moduleID} = tx.module(handle);
    const value = `"values"->'allocated_at'->>0`;
    const {rows} = await tx.query(`SELECT min(instant) AS boundary FROM (
      SELECT CASE WHEN pg_input_is_valid(${value},'timestamptz') THEN (${value})::timestamptz END AS instant
      FROM public.${identifier(table)} WHERE rel_namespace=$1 AND rel_module=$2 AND deleted_at IS NULL
        AND "values"->'network_id'->>0=$3
    ) candidates WHERE instant>$4::timestamptz`, [tx.registry.namespaceID,moduleID,tx.networkId,new Date(asOf)]);
    if (rows[0].boundary && (!next || rows[0].boundary < next)) next = rows[0].boundary;
  }
  return next;
}

async function replaceMonth(tx, month, sourceSnapshot, asOf, validUntil, result) {
  const args = [tx.networkId,month];
  for (const table of ['service_accruals','daily_totals','period_components']) {
    await tx.query(`DELETE FROM ${name(table)} WHERE network_id=$1 AND month_start=$2`,args);
  }
  await tx.query(`INSERT INTO ${name('service_accruals')}
    SELECT $1,$2,x.work_date,x.branch_id,x.employee_id,x.source_key,x.amount_minor,x.base_minor,x.calculation
    FROM jsonb_to_recordset($3) AS x(work_date date,branch_id bigint,employee_id bigint,source_key text,
      amount_minor bigint,base_minor bigint,calculation jsonb)`, [...args,JSON.stringify(result.accruals)]);
  await tx.query(`INSERT INTO ${name('daily_totals')}
    SELECT $1,$2,x.work_date,x.branch_id,x.employee_id,x.amount_minor,x.from_crm,x.from_yclients
    FROM jsonb_to_recordset($3) AS x(work_date date,branch_id bigint,employee_id bigint,amount_minor bigint,
      from_crm boolean,from_yclients boolean)`, [...args,JSON.stringify(result.daily)]);
  await tx.query(`INSERT INTO ${name('period_components')}
    SELECT $1,$2,x.branch_id,x.employee_id,x.amount_minor,x.from_crm
    FROM jsonb_to_recordset($3) AS x(branch_id bigint,employee_id bigint,amount_minor bigint,from_crm boolean)`,
    [...args,JSON.stringify(result.periodComponents)]);
  await tx.query(`UPDATE ${name('month_projection')} SET source_snapshot=$3,calculated_at=$4,valid_until=$5,
    issues=$6,has_period_components=$7 WHERE network_id=$1 AND month_start=$2`,
    [...args,sourceSnapshot,new Date(asOf),validUntil,JSON.stringify(result.issues),result.periodComponents.length > 0]);
}

/** Changes absent from the published snapshot stay pending after a crash,
 * rollback or a concurrent commit. Business writers never lock the worker. */
export async function refreshPayrollProjection(db, {networkId, actorId}, {calculate = previewCrmPayroll} = {}) {
  return db.transaction(async tx => {
    const lock = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',
      [`payroll-projection-worker:${networkId}`]);
    if (!lock.rows[0].acquired) return {state:'busy'};
    const job = (await tx.query(`SELECT m.month_start::text,pg_current_snapshot()::text AS source_snapshot,r.registry_hash,
        floor(extract(epoch FROM transaction_timestamp())*1000)::text AS as_of
      FROM ${name('month_projection')} m JOIN ${name('source_tracking')} r USING(network_id)
      WHERE m.network_id=$1 AND NOT (${currentSnapshot})
      ORDER BY m.calculated_at NULLS FIRST,m.month_start DESC LIMIT 1`,[networkId])).rows[0];
    if (!job) return {state:'idle'};
    const actor = await actorContext(tx,actorId,networkId);
    requireThat(allBranches(actor) && !readPolicy(actor,'employees').ownEmployeeOnly,
      'PAYROLL_PROJECTION_WORKER_FORBIDDEN','Для пересчёта нужен доступ ко всем филиалам и сотрудникам',403);
    readPolicy(actor,'payroll_lines');
    readPolicy(actor,'payroll_periods');
    requireThat(job.registry_hash === payrollProjectionRegistry(tx).hash,
      'PAYROLL_PROJECTION_REGISTRY_INVALID','Требуется повторная регистрация источников зарплаты',409);

    const period = payrollMonth(job.month_start);
    const asOf = Number(job.as_of);
    const validUntil = await nextPaymentBoundary(tx,asOf);
    let plan;
    try {
      plan = await calculate(tx,actor,{periodFrom:period.from,periodTo:period.to},{paymentAsOf:asOf});
    } catch (error) {
      if (!(error instanceof DomainError) || error.status !== 409 && error.status !== 422) throw error;
      plan = {lines:[],issues:[{code:error.code,message:error.message}]};
    }
    const result = projectPayrollMonth(plan,period);
    await replaceMonth(tx,period.from,job.source_snapshot,asOf,validUntil,result);
    await tx.query(`DELETE FROM ${name('source_changes')} WHERE network_id=$1 AND change_xid<(
      SELECT pg_snapshot_xmin(source_snapshot) FROM ${name('month_projection')}
      WHERE network_id=$1 AND source_snapshot IS NOT NULL
      ORDER BY pg_snapshot_xmin(source_snapshot) LIMIT 1
    )`,[networkId]);
    return {state:'published',month:period.from,accruals:result.accruals.length,days:result.daily.length,issues:result.issues.length};
  },{actorId,networkId,isolation:'repeatable read'});
}

function pendingProjection() {
  return {
    rows:[],totals:null,issues:[{code:'SOURCE_RANGE_INCOMPLETE',message:'Начисления пересчитываются.'}],
    coverage:{complete:false,calculationComplete:false,calculationReady:false,closingReady:false,payoutReady:false,refreshing:true},
    capturedAt:new Date().toISOString(),
  };
}

/** Read the registered month, or a safe slice of its additive source facts. */
export async function readPayrollProjection(tx, actor, query) {
  if (query.branchId || query.employeeId || !allBranches(actor) || readPolicy(actor,'employees').ownEmployeeOnly ||
      query.dateFrom.slice(0,7) !== query.dateTo.slice(0,7)) return null;
  const period = payrollMonth(query.dateFrom);
  const fullMonth = query.dateFrom === period.from && query.dateTo === period.to;
  const projection = await projectionStatus(tx,period.from);
  if (!projection || projection.registry_hash !== payrollProjectionRegistry(tx).hash) return null;
  if (!projection.fresh) return pendingProjection();
  if (!fullMonth) {
    if (projection.has_period_components) return null;
    // A native reversal may require its original date inside the requested range.
    // Imported paid facts are already checked individually for that work date.
    const {rows:[{has_native_facts}]} = await tx.query(`SELECT EXISTS (
      SELECT 1 FROM ${name('daily_totals')} WHERE network_id=$1 AND month_start=$2 AND from_crm
    ) AS has_native_facts`,[tx.networkId,period.from]);
    if (has_native_facts) return null;
  }
  const scopedIssues = projection.issues.filter(issue => fullMonth || !issue.workDate ||
    issue.workDate <= query.dateTo && (issue.coverageOnly || issue.workDate >= query.dateFrom));
  const employee = tx.module('employees');
  const {rows} = await tx.query(`WITH daily AS (
    SELECT branch_id,employee_id,amount_minor,from_crm,from_yclients FROM ${name('daily_totals')}
    WHERE network_id=$1 AND month_start=$2 AND work_date BETWEEN $3 AND $4
    UNION ALL
    SELECT branch_id,employee_id,amount_minor,from_crm,false FROM ${name('period_components')}
    WHERE $8::boolean AND network_id=$1 AND month_start=$2
  ), amounts AS (
    SELECT branch_id,employee_id,sum(amount_minor)::text AS amount_minor,
      bool_or(from_crm) AS from_crm,bool_or(from_yclients) AS from_yclients FROM daily GROUP BY branch_id,employee_id
  ), requested_employees AS (
    SELECT employee_id FROM amounts UNION SELECT unnest($7::bigint[])
  )
  SELECT a.branch_id::text,e.id::text AS employee_id,a.amount_minor,a.from_crm,a.from_yclients,
    e."values"->'full_name'->>0 AS employee_name
  FROM requested_employees r JOIN public.${identifier(employee.table)} e
    ON e.id=r.employee_id AND e.rel_namespace=$5 AND e.rel_module=$6 AND e.deleted_at IS NULL AND e."values"->'network_id'->>0=$1::text
  LEFT JOIN amounts a ON a.employee_id=e.id`, [tx.networkId,period.from,query.dateFrom,query.dateTo,
    tx.registry.namespaceID,employee.moduleID,[...new Set(scopedIssues.map(issue => issue.employeeId).filter(Boolean))],fullMonth]);
  const lines = rows.filter(row => row.branch_id).map(row => ({
    ...row,parameters_snapshot_json:{noFact:!row.from_crm&&!row.from_yclients},
    calculationProvenance:row.from_yclients ? row.from_crm ? 'mixed' : 'yclients_paid' : 'crm',
  }));
  const visibleEmployees = new Set(rows.map(row => row.employee_id));
  const issues = scopedIssues.filter(issue => !issue.employeeId || visibleEmployees.has(issue.employeeId));
  const preview = await formatPayrollPreview(tx,actor,{
    lines,issues,total_minor:lines.reduce((sum,line) => sum + BigInt(line.amount_minor),0n).toString(),
  },rows.map(row => [row.employee_id,row.employee_name ?? '']),{showMembershipGaps:false});
  return {...preview,capturedAt:projection.calculated_at.toISOString()};
}

/** Adapter called by the normal, authorized payroll overview after ledger selection. */
export async function readProjectedPayrollPreview(tx, actor, query) {
  return await readPayrollProjection(tx,actor,query) ?? readCurrentPayrollPreview(tx,actor,query);
}
