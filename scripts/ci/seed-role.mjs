import fs from 'node:fs';
import { Database } from '../../modules/domain/store.mjs';

const userId = process.argv[2];
if (process.env.GITHUB_ACTIONS !== 'true' || !/^\d+$/.test(userId ?? '')) throw new Error('Isolated CI identity required');
const fixture = JSON.parse(fs.readFileSync('.runtime/ci-fixture.json', 'utf8'));
const db = new Database();
try {
  await db.transaction(async tx => {
    const employee = await tx.create('employees', { user_id: userId, full_name: 'CI synthetic employee', position_id: fixture.positionId, status: 'active' });
    await tx.create('employee_branches', { employee_id: employee.recordID, branch_id: fixture.branchA, valid_from: '2020-01-01', can_receive_visits: false, active: true });
  }, { actorId: fixture.adminId, networkId: fixture.networkId });
} finally {
  await db.close();
}
