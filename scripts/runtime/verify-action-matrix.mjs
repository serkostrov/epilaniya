#!/usr/bin/env node

/**
 * Read the current Corteza workflow execute matrix without changing native or
 * project state.  The capability client is used only for permissions/trace;
 * workflow definitions and workflow execution endpoints are deliberately not
 * called.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENV_PATH = path.join(ROOT, '.runtime/environment.json');
const CAPABILITY_PATH = path.join(ROOT, '.runtime/capability-client.json');
const REGISTRY_PATH = path.join(ROOT, 'config/generated/registry.json');
const CUTOVER_PATH = path.join(ROOT, '.runtime/action-access-cutover.json');
const JSON_PATH = path.join(ROOT, 'docs/actions-audit/current-permission-matrix.json');
const MD_PATH = path.join(ROOT, 'docs/actions-audit/current-permission-matrix.md');
const OPERATION = 'execute';
const ACCESS = new Map([[1, 'allow'], [0, 'deny'], [-1, 'inherit']]);
const FOCUS_ROLES = [
  'epilaniya-manager',
  'epilaniya-administrator',
  'epilaniya-owner',
  'epilaniya-configurator',
];
const OPERATOR_ID = '513238991351119873';
const EXPECTED_OPERATOR_ACTIONS = 19;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function numericID(value, label) {
  const id = String(value ?? '');
  if (!/^\d+$/.test(id) || id === '0') throw new Error(`Invalid ${label} ID in registry`);
  return id;
}

function nativeResource(workflowID) {
  return `corteza::automation:workflow/${numericID(workflowID, 'workflow')}`;
}

function traceAccess(row) {
  return ['allow', 'deny', 'inherit'].includes(row?.access) ? row.access : 'unknown';
}

function dbAccess(value) {
  const n = Number(value);
  return ACCESS.get(n) ?? 'unknown';
}

function oneExecute(rows, resource, label) {
  const matches = rows.filter(row => row.resource === resource && row.operation === OPERATION);
  if (matches.length !== 1) {
    throw new Error(`${label}: expected one execute trace row for ${resource}, got ${matches.length}`);
  }
  return traceAccess(matches[0]);
}

async function oauthToken(settings, credentials) {
  const basic = Buffer.from(`${credentials.clientID}:${credentials.clientSecret}`).toString('base64');
  const response = await fetch(`http://127.0.0.1:${Number(settings.corteza_port)}/auth/oauth2/token`, {
    method: 'POST',
    headers: {authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json'},
    body: 'grant_type=client_credentials&scope=api',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Capability OAuth token request failed with HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.access_token !== 'string' || !body.access_token) throw new Error('Capability OAuth token response was incomplete');
  return body.access_token;
}

async function trace({port, token, roleIDs, userID, resources}) {
  const query = new URLSearchParams();
  for (const roleID of roleIDs ?? []) query.append('roleID[]', roleID);
  if (userID) query.set('userID', numericID(userID, 'user'));
  for (const resource of resources) query.append('resource[]', resource);
  const response = await fetch(`http://127.0.0.1:${Number(port)}/api/automation/permissions/trace?${query}`, {
    headers: {authorization: `Bearer ${token}`, accept: 'application/json'},
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error(`Native permissions trace failed with HTTP ${response.status}`);
  const body = await response.json();
  const rows = body?.response ?? body;
  if (!Array.isArray(rows)) throw new Error('Native permissions trace response was not an array');
  return rows;
}

function dsn(settings) {
  const user = encodeURIComponent(String(settings.database_user));
  const password = encodeURIComponent(String(settings.database_password));
  const database = encodeURIComponent(String(settings.database));
  return `postgres://${user}:${password}@127.0.0.1:${Number(settings.postgres_port)}/${database}?sslmode=disable`;
}

async function readDatabase(settings, roleIDs, resources, workflowIDs) {
  const pool = new pg.Pool({connectionString: dsn(settings), max: 2, application_name: 'epilaniya-action-matrix-audit'});
  try {
    const rules = await pool.query(
      `SELECT rel_role::text AS role_id, resource, access
         FROM rbac_rules
        WHERE operation = $3
          AND rel_role = ANY($1::numeric[])
          AND resource = ANY($2::text[])
        ORDER BY rel_role, resource`,
      [roleIDs, resources, OPERATION],
    );
    const active = await pool.query(
      `SELECT id::text
         FROM automation_workflows
        WHERE id = ANY($1::numeric[])
          AND enabled = true
          AND deleted_at IS NULL
        ORDER BY id`,
      [workflowIDs],
    );
    const memberships = await pool.query(
      `SELECT rel_role::text AS role_id
         FROM role_members
        WHERE rel_resource = $1
        ORDER BY rel_role`,
      [`corteza::system:user/${OPERATOR_ID}`],
    );
    return {rules: rules.rows, activeWorkflowIDs: active.rows.map(row => row.id), operatorRoleIDs: memberships.rows.map(row => row.role_id)};
  } finally {
    await pool.end();
  }
}

function markdown(report) {
  const lines = [
    '# Текущая матрица прав WF execute',
    '',
    `Проверено: \`${report.checkedAt}\`.`,
    `Область: Corteza на \`${report.scope.baseUrl}\`, registry \`${report.scope.registry}\`, ${report.scope.roleCount} ролей × ${report.scope.workflowCount} workflows.`,
    'Проверка read-only: вызван только `GET /api/automation/permissions/trace`; определения workflows и запуск workflows не запрашивались.',
    '',
    `Итог: native allow ${report.comparison.nativeAllowCells}/${report.comparison.totalCells}; явных DB allow ${report.comparison.dbExplicitAllowCells}; расхождений ${report.comparison.mismatchCount}.`,
    `Активных workflows в DB: ${report.liveOperator.enabledWorkflowCount}.`,
    `Baseline effective: ${report.baseline.changedCellCount} изменений, ожидалось 7; readback совпадает: ${report.baseline.allChangedCellsReadBack}.`,
    '',
    '## По workflow',
    '',
    '| Workflow | Native allow | DB explicit allow | Расхождение |',
    '| --- | --- | --- | --- |',
  ];
  for (const workflow of report.workflows) {
    const native = workflow.roles.filter(role => role.nativeAccess === 'allow').map(role => role.roleHandle).join(', ') || '—';
    const db = workflow.roles.filter(role => role.dbAccess === 'allow').map(role => role.roleHandle).join(', ') || '—';
    const mismatch = workflow.roles.filter(role => role.matches === false).map(role => role.roleHandle).join(', ') || '—';
    lines.push(`| ${workflow.code} | ${native} | ${db} | ${mismatch} |`);
  }
  lines.push('', '## Роли', '', '| Роль | Native allow | DB explicit allow |', '| --- | --- | --- |');
  for (const role of report.roles) {
    lines.push(`| ${role.handle} | ${role.nativeAllowed.join(', ') || '—'} | ${role.dbExplicitAllowed.join(', ') || '—'} |`);
  }
  lines.push('', '## WF-29 и выбранные роли', '', '| Роль | Native | DB | Совпало |', '| --- | --- | --- | --- |');
  for (const item of report.highlights.wf29.roles) lines.push(`| ${item.roleHandle} | ${item.nativeAccess} | ${item.dbAccess} | ${item.matches} |`);
  lines.push(`| manager + administrator | ${report.highlights.wf29.managerAdministrator.nativeAccess} | — | — |`);
  lines.push('', '## Сочетание manager + administrator', '', `Native allow: ${report.managerAdministratorCombo.nativeAllowed.join(', ') || '—'}.`, '');
  lines.push(`В trace переданы roleID manager и administrator; получено ${report.managerAdministratorCombo.traceRows} execute строк.`, '', '## Frontend operator', '');
  lines.push(`UserID: \`${report.liveOperator.userID}\`; membership role IDs: ${report.liveOperator.membershipRoleIDs.join(', ') || '—'}.`);
  lines.push(`Native allow actions: ${report.liveOperator.nativeAllowedActions.join(', ') || '—'}.`);
  lines.push(`Количество: ${report.liveOperator.nativeAllowedActions.length}; ожидалось ${report.liveOperator.expectedActionCount}; WF-29 отсутствует: ${report.liveOperator.wf29Absent}; совпадает с domain resolver по active workflows: ${report.liveOperator.matchesDomainResolver}.`);
  lines.push('', '## Ограничения', '', '- `deny` и `inherit` считаются недоступными для сравнения с domain allow.', '- Отчёт фиксирует состояние на момент `checkedAt`; это не замена runtime acceptance после изменения ролей или workflow.', '');
  return lines.join('\n');
}

async function main() {
  const settings = readJson(ENV_PATH);
  if (path.resolve(String(settings.project_root)) !== ROOT) throw new Error('Runtime project_root does not match this project');
  if (Number(settings.corteza_port) !== 18082) throw new Error('Audit is restricted to Corteza 127.0.0.1:18082');
  const credentials = readJson(CAPABILITY_PATH);
  const registry = readJson(REGISTRY_PATH);
  const roleEntries = Object.entries(registry.roles ?? {});
  const workflowEntries = Object.entries(registry.workflows ?? {});
  if (roleEntries.length !== 13) throw new Error(`Expected 13 registry roles, got ${roleEntries.length}`);
  if (workflowEntries.length !== 34 || !registry.workflows?.['WF-34']) throw new Error(`Expected 34 registry workflows including WF-34, got ${workflowEntries.length}`);
  const roles = roleEntries.map(([handle, id]) => ({handle, roleID: numericID(typeof id === 'object' ? id.roleID : id, `role ${handle}`)}));
  const workflows = workflowEntries.map(([code, flow]) => ({code, workflowID: numericID(flow.workflowID, `workflow ${code}`), resource: nativeResource(flow.workflowID)}));
  const roleIDs = roles.map(role => role.roleID);
  const resources = workflows.map(workflow => workflow.resource);
  const workflowIDs = workflows.map(workflow => workflow.workflowID);

  const token = await oauthToken(settings, credentials);
  const db = await readDatabase(settings, roleIDs, resources, workflowIDs);
  const roleNative = new Map();
  const traceCalls = [];
  for (const role of roles) {
    const rows = await trace({port: settings.corteza_port, token, roleIDs: [role.roleID], resources});
    traceCalls.push({kind: 'role', roleHandle: role.handle, roleIDs: [role.roleID], traceRows: rows.length, executeRows: rows.filter(row => row.operation === OPERATION).length});
    roleNative.set(role.handle, new Map(workflows.map(workflow => [workflow.code, oneExecute(rows, workflow.resource, role.handle)])));
  }
  const manager = roles.find(role => role.handle === 'epilaniya-manager');
  const administrator = roles.find(role => role.handle === 'epilaniya-administrator');
  const comboRows = await trace({port: settings.corteza_port, token, roleIDs: [manager.roleID, administrator.roleID], resources});
  traceCalls.push({kind: 'role-combination', roleHandles: [manager.handle, administrator.handle], roleIDs: [manager.roleID, administrator.roleID], traceRows: comboRows.length, executeRows: comboRows.filter(row => row.operation === OPERATION).length});
  const comboNative = new Map(workflows.map(workflow => [workflow.code, oneExecute(comboRows, workflow.resource, 'manager+administrator')]));
  const userRows = await trace({port: settings.corteza_port, token, userID: OPERATOR_ID, resources});
  traceCalls.push({kind: 'user', userID: OPERATOR_ID, traceRows: userRows.length, executeRows: userRows.filter(row => row.operation === OPERATION).length});
  const userNative = new Map(workflows.map(workflow => [workflow.code, oneExecute(userRows, workflow.resource, `user ${OPERATOR_ID}`)]));

  const dbMap = new Map();
  for (const rule of db.rules) {
    const key = `${rule.role_id}:${rule.resource}`;
    if (dbMap.has(key)) throw new Error(`Duplicate DB execute rule for ${key}`);
    dbMap.set(key, dbAccess(rule.access));
  }
  const roleHandleByID = new Map(roles.map(role => [role.roleID, role.handle]));
  const workflowByResource = new Map(workflows.map(workflow => [workflow.resource, workflow]));
  const mismatches = [];
  let nativeAllowCells = 0;
  let dbExplicitAllowCells = 0;
  const roleReports = roles.map(role => {
    const nativeAllowed = [];
    const dbExplicitAllowed = [];
    const cells = workflows.map(workflow => {
      const nativeAccess = roleNative.get(role.handle).get(workflow.code);
      const dbAccessValue = dbMap.get(`${role.roleID}:${workflow.resource}`) ?? 'inherit';
      if (nativeAccess === 'allow') { nativeAllowCells += 1; nativeAllowed.push(workflow.code); }
      if (dbAccessValue === 'allow') { dbExplicitAllowCells += 1; dbExplicitAllowed.push(workflow.code); }
      const matches = (nativeAccess === 'allow') === (dbAccessValue === 'allow');
      const cell = {workflowCode: workflow.code, nativeAccess, dbAccess: dbAccessValue, matches};
      if (!matches) mismatches.push({roleHandle: role.handle, roleID: role.roleID, ...cell});
      return cell;
    });
    return {handle: role.handle, roleID: role.roleID, nativeAllowed, dbExplicitAllowed, cells};
  });
  const reportWorkflows = workflows.map(workflow => ({
    code: workflow.code,
    workflowID: workflow.workflowID,
    resource: workflow.resource,
    roles: roles.map(role => {
      const roleReport = roleReports.find(item => item.handle === role.handle);
      const cell = roleReport.cells.find(item => item.workflowCode === workflow.code);
      return {roleHandle: role.handle, roleID: role.roleID, nativeAccess: cell.nativeAccess, dbAccess: cell.dbAccess, matches: cell.matches};
    }),
  }));
  const activeWorkflowSet = new Set(db.activeWorkflowIDs);
  const nativeAllowedActions = workflows.filter(workflow => userNative.get(workflow.code) === 'allow').map(workflow => workflow.code);
  const resolverEquivalent = workflows.filter(workflow => activeWorkflowSet.has(workflow.workflowID) && userNative.get(workflow.code) === 'allow').map(workflow => workflow.code);
  const wf29 = workflows.find(workflow => workflow.code === 'WF-29');
  const focus = FOCUS_ROLES.map(handle => {
    const role = roles.find(item => item.handle === handle);
    const roleReport = roleReports.find(item => item.handle === handle);
    const cell = roleReport.cells.find(item => item.workflowCode === 'WF-29');
    return {roleHandle: handle, roleID: role.roleID, nativeAccess: cell.nativeAccess, dbAccess: cell.dbAccess, matches: cell.matches};
  });
  const cutover = fs.existsSync(CUTOVER_PATH) ? readJson(CUTOVER_PATH) : null;
  const baselineChanges = (cutover?.changes ?? []).map(change => {
    const role = roles.find(item => item.handle === change.role);
    const workflow = workflows.find(item => item.code === change.code);
    if (!role || !workflow) throw new Error(`Baseline cutover references unknown ${change.role}/${change.code}`);
    const cell = roleReports.find(item => item.handle === role.handle).cells.find(item => item.workflowCode === workflow.code);
    return {
      code: change.code,
      roleHandle: change.role,
      roleID: role.roleID,
      expectedAccess: change.access,
      nativeAccess: cell.nativeAccess,
      dbAccess: cell.dbAccess,
      matchesExpected: cell.nativeAccess === change.access && cell.dbAccess === change.access,
    };
  });
  const report = {
    checkedAt: new Date().toISOString(),
    scope: {
      readOnly: true,
      baseUrl: `http://127.0.0.1:${Number(settings.corteza_port)}`,
      registry: 'config/generated/registry.json',
      roleCount: roles.length,
      workflowCount: workflows.length,
      traceEndpoint: 'GET /api/automation/permissions/trace',
      traceParameters: ['roleID[]', 'userID', 'resource[]'],
      workflowDefinitionsRead: false,
      workflowsExecuted: false,
      comparisonRule: 'native access allow and DB access allow are equivalent; deny/inherit are unavailable',
    },
    baseline: {
      name: cutover?.baseline ?? 'unavailable',
      source: fs.existsSync(CUTOVER_PATH) ? '.runtime/action-access-cutover.json' : null,
      applied: cutover?.applied ?? null,
      appliedAt: cutover?.appliedAt ?? null,
      changedCellCount: baselineChanges.length,
      expectedSevenChanges: baselineChanges.length === 7,
      allChangedCellsReadBack: baselineChanges.every(change => change.matchesExpected),
      changes: baselineChanges,
    },
    traceCalls,
    roles: roleReports,
    workflows: reportWorkflows,
    comparison: {
      totalCells: roles.length * workflows.length,
      nativeAllowCells,
      dbExplicitRuleCount: db.rules.length,
      dbExplicitAllowCells,
      mismatchCount: mismatches.length,
      mismatches,
      activeWorkflowCount: db.activeWorkflowIDs.length,
    },
    highlights: {
      wf29: {
        workflowID: wf29.workflowID,
        roles: focus,
        managerAdministrator: {
          roleIDs: [manager.roleID, administrator.roleID],
          nativeAccess: comboNative.get('WF-29'),
        },
      },
      selectedRoles: focus,
    },
    managerAdministratorCombo: {
      roleIDs: [manager.roleID, administrator.roleID],
      nativeAllowed: workflows.filter(workflow => comboNative.get(workflow.code) === 'allow').map(workflow => workflow.code),
      traceRows: comboRows.filter(row => row.operation === OPERATION).length,
      expectedTraceRows: workflows.length,
    },
    liveOperator: {
      userID: OPERATOR_ID,
      membershipRoleIDs: db.operatorRoleIDs,
      membershipRoleHandles: db.operatorRoleIDs.map(id => roleHandleByID.get(id) ?? `native:${id}`),
      enabledWorkflowCount: db.activeWorkflowIDs.length,
      nativeAllowedActions,
      expectedActionCount: EXPECTED_OPERATOR_ACTIONS,
      actionCountMatchesExpectation: nativeAllowedActions.length === EXPECTED_OPERATOR_ACTIONS,
      wf29Absent: !nativeAllowedActions.includes('WF-29'),
      matchesDomainResolver: JSON.stringify(nativeAllowedActions) === JSON.stringify(resolverEquivalent),
      resolverEquivalentActions: resolverEquivalent,
    },
  };
  fs.mkdirSync(path.dirname(JSON_PATH), {recursive: true});
  fs.writeFileSync(JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, {mode: 0o644});
  fs.writeFileSync(MD_PATH, markdown(report), {mode: 0o644});
  fs.chmodSync(JSON_PATH, 0o644);
  fs.chmodSync(MD_PATH, 0o644);
  console.log(JSON.stringify({
    checkedAt: report.checkedAt,
    roleCount: report.scope.roleCount,
    workflowCount: report.scope.workflowCount,
    totalCells: report.comparison.totalCells,
    nativeAllowCells: report.comparison.nativeAllowCells,
    dbExplicitRuleCount: report.comparison.dbExplicitRuleCount,
    dbExplicitAllowCells: report.comparison.dbExplicitAllowCells,
    mismatchCount: report.comparison.mismatchCount,
    operatorActionCount: report.liveOperator.nativeAllowedActions.length,
    operatorWf29Absent: report.liveOperator.wf29Absent,
    operatorMatchesDomainResolver: report.liveOperator.matchesDomainResolver,
    files: [path.relative(ROOT, JSON_PATH), path.relative(ROOT, MD_PATH)],
  }, null, 2));
}

main().catch(error => {
  console.error(`Action matrix audit failed: ${error.message}`);
  process.exitCode = 1;
});
