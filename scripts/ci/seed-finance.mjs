import fs from 'node:fs';
import { Database } from '../../modules/domain/store.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Isolated CI runtime required');
const fixture = JSON.parse(fs.readFileSync('.runtime/ci-fixture.json', 'utf8'));
const db = new Database();
try {
  const accounts = await db.transaction(async tx => {
    const create = (branchId, code, balance) => tx.create('cash_accounts', {
      branch_id: branchId, code, name: code, kind: 'cash', currency: 'RUB',
      opening_balance_minor: balance, opening_balance_at: '2020-01-01T00:00:00Z', active: true,
    });
    return [await create(fixture.branchA, 'CI_CASH_A', '12300'), await create(fixture.branchB, 'CI_CASH_B', '45600')];
  }, { actorId: fixture.adminId, networkId: fixture.networkId });
  fs.writeFileSync('.runtime/ci-finance.json', JSON.stringify({ accounts: accounts.map(account => account.recordID) }), { flag: 'wx', mode: 0o600 });
} finally {
  await db.close();
}
