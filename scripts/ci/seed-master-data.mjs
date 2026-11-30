import fs from 'node:fs';
import { Database } from '../../modules/domain/store.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Isolated CI runtime required');
const fixture = JSON.parse(fs.readFileSync('.runtime/ci-fixture.json', 'utf8'));
const users = JSON.parse(fs.readFileSync('.runtime/ci-master-users.json', 'utf8'));
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const monthStart = `${today.slice(0, 7)}-01`;
const monthEnd = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10);
const db = new Database();
try {
  const result = await db.transaction(async tx => {
    const employees = [];
    for (const user of users) {
      const employee = await tx.create('employees', { user_id: user.userId, full_name: `CI_MASTER_${user.kind.toUpperCase()}`, position_id: fixture.positionId, status: 'active' });
      employees.push(employee.recordID);
      await tx.create('employee_branches', { employee_id: employee.recordID, branch_id: fixture.branchA, valid_from: '2020-01-01', can_receive_visits: true, active: true });
      if (user.kind === 'b') await tx.create('employee_branches', { employee_id: employee.recordID, branch_id: fixture.branchB, valid_from: '2020-01-01', can_receive_visits: true, active: true });
    }
    const state = await tx.create('lifecycle_states', { entity_kind: 'visit', code: 'CI_BOOKED', name: 'CI booked', sort_order: '1', is_initial: true, is_terminal: false, occupies_slot: true, counts_as_attended: false, active: true });
    const clients = [];
    for (const name of ['CI_CLIENT_OWN', 'CI_CLIENT_OTHER', 'CI_CLIENT_OTHER_BRANCH']) clients.push((await tx.create('clients', { full_name: name, active: true })).recordID);
    for (const [employee, client, branch] of [[employees[0], clients[0], fixture.branchA], [employees[1], clients[1], fixture.branchA], [employees[1], clients[2], fixture.branchB]]) {
      await tx.create('visits', { branch_id: branch, employee_id: employee, client_id: client, state_id: state.recordID, starts_at: `${today}T09:00:00Z`, ends_at: `${today}T10:00:00Z`, origin: 'admin' });
    }
    const scheme = await tx.create('motivation_schemes', { policy_key: 'CI_SCHEME', version: '1', publication_state: 'draft', name: 'CI scheme' });
    const component = await tx.create('motivation_components', { scheme_id: scheme.recordID, code: 'CI_FIXED', name: 'CI fixed', basis: 'fixed', calculation: 'fixed_amount', eligibility_json: {}, credit_employee_rule_json: {}, sort_order: '1' });
    const period = await tx.create('payroll_periods', { period_from: monthStart, period_to: monthEnd, state: 'open' });
    const run = await tx.create('payroll_runs', { period_id: period.recordID, state: 'succeeded', policy_versions_json: { scope: { completeNetwork: true } }, source_watermark: 'CI synthetic', total_minor: '1111000' });
    const lines = [];
    for (const [employee, amount] of [[employees[0], '123400'], [employees[1], '987600']]) {
      const line = await tx.create('payroll_lines', { payroll_run_id: run.recordID, employee_id: employee, branch_id: fixture.branchA, component_id: component.recordID, parameters_snapshot_json: {}, amount_minor: amount });
      lines.push(line.recordID);
    }
    await tx.update('payroll_periods', period.recordID, { state: 'calculated', active_run_id: run.recordID });
    return { employees, lines, today, monthStart, monthEnd };
  }, { actorId: fixture.adminId, networkId: fixture.networkId });
  fs.writeFileSync('.runtime/ci-master-fixture.json', JSON.stringify(result), { flag: 'wx', mode: 0o600 });
} finally {
  await db.close();
}
