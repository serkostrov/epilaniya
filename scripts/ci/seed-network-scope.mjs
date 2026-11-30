import fs from 'node:fs';
import { Database } from '../../modules/domain/store.mjs';

if (process.env.GITHUB_ACTIONS !== 'true' || !['initial', 'expand'].includes(process.argv[2])) throw new Error('Isolated CI runtime required');
const fixture = JSON.parse(fs.readFileSync('.runtime/ci-fixture.json', 'utf8'));
const user = JSON.parse(fs.readFileSync('.runtime/ci-network-user.json', 'utf8'));
const path = '.runtime/ci-network-fixture.json';
const db = new Database();
try {
  if (process.argv[2] === 'initial') {
    const result = await db.transaction(async tx => {
      const employee = await tx.create('employees', { user_id: user.userId, full_name: 'CI_NETWORK_USER', position_id: fixture.positionId, status: 'active' });
      await tx.create('employee_branches', { employee_id: employee.recordID, branch_id: fixture.branchA, valid_from: '2020-01-01', can_receive_visits: false, active: true });
      const interval = async branch => tx.create('work_intervals', { branch_id: branch, kind: 'work', starts_at: '2026-06-01T09:00:00Z', ends_at: '2026-06-01T10:00:00Z' });
      const own = await interval(fixture.branchA), otherBranch = await interval(fixture.branchB);
      const network = await tx.create('networks', { code: 'CI_NETWORK_OTHER', name: 'CI other network', base_currency: 'RUB', timezone: 'Europe/Moscow', active: true });
      tx.networkId = network.recordID;
      const city = await tx.create('cities', { code: 'CI_CITY_OTHER', name: 'CI city other', timezone: 'Europe/Moscow', active: true });
      const branch = await tx.create('branches', { code: 'CI_BRANCH_OTHER', name: 'CI branch other', city_id: city.recordID, address: 'CI address', timezone: 'Europe/Moscow', opening_hours_json: {}, active: true });
      const position = await tx.create('positions', { code: 'CI_POSITION_OTHER', name: 'CI position other', active: true });
      const otherNetwork = await interval(branch.recordID);
      return { networkId: network.recordID, branchId: branch.recordID, positionId: position.recordID, own: own.recordID, otherBranch: otherBranch.recordID, otherNetwork: otherNetwork.recordID };
    }, { actorId: fixture.adminId, networkId: fixture.networkId });
    fs.writeFileSync(path, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  } else {
    const second = JSON.parse(fs.readFileSync(path, 'utf8'));
    await db.transaction(async tx => {
      if ((await tx.list('employees', { where: { user_id: user.userId } })).length) throw new Error('Second-network assignment already exists');
      const employee = await tx.create('employees', { user_id: user.userId, full_name: 'CI_NETWORK_USER_OTHER', position_id: second.positionId, status: 'active' });
      await tx.create('employee_branches', { employee_id: employee.recordID, branch_id: second.branchId, valid_from: '2020-01-01', can_receive_visits: false, active: true });
    }, { actorId: fixture.adminId, networkId: second.networkId });
  }
} finally {
  await db.close();
}
