import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Database, identifier } from '../../modules/domain/store.mjs';

if (process.env.GITHUB_ACTIONS !== 'true' || !['before', 'after'].includes(process.argv[2])) throw new Error('Isolated CI mode required');
const fixture = JSON.parse(fs.readFileSync('.runtime/ci-fixture.json', 'utf8'));
const db = new Database();
try {
  const contents = await db.transaction(async tx => {
    const result = {};
    for (const handle of ['visits', 'payroll_periods', 'payroll_runs', 'payroll_lines']) {
      const module = tx.module(handle);
      result[handle] = (await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND "values"->'network_id'->>0=$3 ORDER BY id`, [String(module.moduleID), String(tx.registry.namespaceID), fixture.networkId])).rows;
    }
    return result;
  }, { actorId: fixture.adminId, networkId: fixture.networkId });
  const digest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  const path = '.runtime/ci-master-readonly.json';
  if (process.argv[2] === 'before') fs.writeFileSync(path, JSON.stringify({ digest }), { flag: 'wx', mode: 0o600 });
  else if (JSON.parse(fs.readFileSync(path, 'utf8')).digest !== digest) throw new Error('Personal reads changed synthetic visits or payroll');
  else console.log('Personal reads did not change synthetic visits or payroll');
} finally {
  await db.close();
}
