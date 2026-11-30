import fs from 'node:fs';
import { Database } from '../../modules/domain/store.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Isolated CI runtime required');
const credentials = JSON.parse(fs.readFileSync('.runtime/admin-credentials.json', 'utf8'));
const db = new Database();
try {
  const admin = (await db.pool.query('SELECT id::text FROM users WHERE email=$1 AND deleted_at IS NULL', [credentials.email])).rows[0];
  if (!admin) throw new Error('Synthetic runtime administrator is missing');
  const fixture = await db.transaction(async tx => {
    const network = await tx.create('networks', { code: 'CI_NETWORK', name: 'CI network', base_currency: 'RUB', timezone: 'Europe/Moscow', active: true });
    tx.networkId = network.recordID;
    const city = await tx.create('cities', { code: 'CI_CITY', name: 'CI city', timezone: 'Europe/Moscow', active: true });
    const branch = async code => tx.create('branches', { code, name: code, city_id: city.recordID, address: 'CI address', timezone: 'Europe/Moscow', opening_hours_json: { weekdays: [1, 2, 3, 4, 5], from: '11:00', to: '20:00' }, active: true });
    const branchA = await branch('CI_A');
    const branchB = await branch('CI_B');
    const position = await tx.create('positions', { code: 'CI_POSITION', name: 'CI position', active: true });
    return { adminId: admin.id, networkId: network.recordID, branchA: branchA.recordID, branchB: branchB.recordID, positionId: position.recordID };
  }, { actorId: admin.id });
  fs.writeFileSync('.runtime/ci-fixture.json', JSON.stringify(fixture), { flag: 'wx', mode: 0o600 });
} finally {
  await db.close();
}
