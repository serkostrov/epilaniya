import { canAccess } from '../access/access-policy.mjs';
import { authorizeCommand, localDateInZone, readPolicy, requireBranch, requireRecord } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { readReportRows } from '../reporting/report-source.mjs';

export const payrollBonusBases = ['net_service_price', 'paid_money'];
const isId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const isDate = value => typeof value === 'string' && /^[1-9]\d{3}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const columns = `branch_id::text AS "branchId", scheme_id::text AS "schemeId", version, basis,
  effective_from::text AS "effectiveFrom", operation_id::text AS "operationId"`;

async function scope(tx, actor, { networkId, branchId, schemeId }) {
  requireThat(isId(networkId) && networkId === tx.networkId && networkId === actor.networkId &&
    isId(branchId) && isId(schemeId), 'PAYROLL_BONUS_BASIS_CONTEXT', 'Укажите сеть, филиал и схему мотивации', 422);
  readPolicy(actor, 'motivation_schemes');
  readPolicy(actor, 'payroll_scheme_rules');
  requireBranch(actor, branchId);
  const branch = await tx.get('branches', branchId);
  const scheme = await tx.get('motivation_schemes', schemeId);
  requireRecord(actor, branch);
  requireRecord(actor, scheme);
  requireThat(scheme.publication_state === 'published' && scheme.calculation_mode === 'yclients_v1',
    'PAYROLL_BONUS_SCHEME_UNAVAILABLE', 'Выберите опубликованную схему расчёта по услугам', 409);
  const links = await tx.list('payroll_scheme_rules', { where: { scheme_id: schemeId }, limit: 1000 });
  requireThat(links.length && links.length < 1000 && links.every(row => row.network_id === networkId && row.branch_id === branchId),
    'PAYROLL_BONUS_SCHEME_BRANCH_MISMATCH', 'Схема расчёта относится к другому филиалу', 403);
  return { branch, scheme, today: localDateInZone(branch.timezone),
    schemeStart: scheme.effective_from ? localDateInZone(branch.timezone, new Date(scheme.effective_from)) : null };
}

async function latestVersions(tx, branchId, schemeId, today) {
  const { rows } = await tx.query(`SELECT ${columns} FROM public.epilaniya_payroll_bonus_basis
    WHERE network_id=$1 AND branch_id=$2 AND scheme_id=$3
      AND (version=(SELECT max(version) FROM public.epilaniya_payroll_bonus_basis WHERE network_id=$1 AND branch_id=$2 AND scheme_id=$3)
        OR effective_from=(SELECT max(effective_from) FROM public.epilaniya_payroll_bonus_basis
          WHERE network_id=$1 AND branch_id=$2 AND scheme_id=$3 AND effective_from<=$4))
    ORDER BY version DESC`, [tx.networkId, branchId, schemeId, today]);
  return { latest: rows[0] ?? null, current: rows.find(row => row.effectiveFrom <= today) ?? null };
}

export async function readPayrollBonusBasis(tx, actor, request) {
  const { branch, today, schemeStart } = await scope(tx, actor, request);
  return { ...request, today, schemeStart, editable: branch.active === true && actor.allowedActions?.includes('WF-41') === true &&
      actor.allowedActions?.includes('WF-24') === true && canAccess(actor, 'editableModules', 'motivation_schemes'),
    ...await latestVersions(tx, request.branchId, request.schemeId, today) };
}

export function parsePayrollBonusBasisQuery(params) {
  const keys = ['networkId', 'branchId', 'schemeId'];
  requireThat([...params.keys()].length === keys.length && keys.every(key => params.getAll(key).length === 1 && isId(params.get(key))),
    'PAYROLL_BONUS_BASIS_CONTEXT', 'Укажите сеть, филиал и схему мотивации', 422);
  return Object.fromEntries(params);
}

export async function authorizePayrollBonusBasisWrite(tx, actor, request) {
  const value = request?.values;
  requireThat(value && typeof value === 'object' && Object.keys(value).length === 5 &&
    isDate(value.effectiveFrom) && payrollBonusBases.includes(value.bonusCommissionBasis) &&
    Number.isSafeInteger(value.expectedVersion) && value.expectedVersion >= 0 && value.expectedVersion < 2147483647,
  'PAYROLL_BONUS_BASIS_INVALID', 'Укажите дату, способ расчёта и текущую версию', 422);
  authorizeCommand(actor, 'WF-41');
  authorizeCommand(actor, 'WF-24');
  requireThat(canAccess(actor, 'editableModules', 'motivation_schemes'),
    'ROLE_FORBIDDEN', 'Нет права изменения настроек мотивации', 403);
  return scope(tx, actor, { networkId: request.networkId, branchId: value.branchId, schemeId: value.schemeId });
}

export async function publishPayrollBonusBasis(tx, actor, request) {
  await tx.lock(`reporting:${tx.networkId}`);
  const { branch, scheme, today, schemeStart } = await authorizePayrollBonusBasisWrite(tx, actor, request);
  const { branchId, schemeId, effectiveFrom, bonusCommissionBasis, expectedVersion } = request.values;
  requireThat(branch.active === true && schemeStart && effectiveFrom >= schemeStart &&
    (!scheme.effective_to || effectiveFrom < localDateInZone(branch.timezone, new Date(scheme.effective_to))),
  'PAYROLL_BONUS_BASIS_DATE_INVALID', 'Дата должна входить в срок действия схемы', 409);
  requireThat(isId(tx.operationId) && isId(actor.id), 'OPERATION_REQUIRED', 'Настройка сохраняется бизнес-операцией', 409);
  const { latest } = await latestVersions(tx, branchId, schemeId, today);
  requireThat(expectedVersion === (latest?.version ?? 0), 'REVISION_CONFLICT', 'Настройка изменилась, обновите данные', 409);
  requireThat(!latest || (effectiveFrom > latest.effectiveFrom && effectiveFrom >= today), 'PAYROLL_BONUS_BASIS_DATE_INVALID',
    'Дата новой версии должна быть позже предыдущей и не раньше сегодняшней', 409);
  const periods = await readReportRows(tx, 'payroll_periods', { where: { state: ['approved', 'closed'] } });
  requireThat(!periods.some(period => period.period_to >= effectiveFrom &&
    (!scheme.effective_to || period.period_from < localDateInZone(branch.timezone, new Date(scheme.effective_to)))),
  'PAYROLL_PERIOD_CLOSED', 'Настройка не может затронуть закрытый период', 409);
  const { rows } = await tx.query(`INSERT INTO public.epilaniya_payroll_bonus_basis
    (network_id, branch_id, scheme_id, version, effective_from, basis, actor_id, operation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${columns}`,
  [tx.networkId, branchId, schemeId, expectedVersion + 1, effectiveFrom, bonusCommissionBasis, actor.id, tx.operationId]);
  return { action: 'bonus_basis_publish', networkId: tx.networkId, basis: rows[0] };
}

export async function loadPayrollBonusBases(tx, schemeIds, dateTo) {
  if (!schemeIds.length) return [];
  return (await tx.query(`SELECT ${columns} FROM public.epilaniya_payroll_bonus_basis
    WHERE network_id=$1 AND scheme_id=ANY($2::bigint[]) AND effective_from<=$3
    ORDER BY branch_id,scheme_id,effective_from`, [tx.networkId, schemeIds, dateTo])).rows;
}

export function payrollBonusBasisOnDay(versions, { branchId, schemeId, workDate }) {
  return versions.filter(row => row.branchId === branchId && row.schemeId === schemeId && row.effectiveFrom <= workDate)
    .reduce((latest, row) => !latest || row.effectiveFrom > latest.effectiveFrom ? row : latest, null);
}
