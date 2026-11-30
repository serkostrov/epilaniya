import {Database} from '../../modules/domain/store.mjs';
import {refreshPayrollProjection} from '../../modules/domain/payroll/payroll-service-projection.mjs';

const networkId = process.env.EPILANIYA_PAYROLL_PROJECTION_NETWORK_ID;
const actorId = process.env.EPILANIYA_PAYROLL_PROJECTION_ACTOR_ID;
if (![networkId,actorId].every(id => /^[1-9]\d{0,18}$/.test(id ?? '') && BigInt(id) <= 9223372036854775807n)) {
  throw new Error('PAYROLL_PROJECTION_WORKER_SCOPE_REQUIRED');
}
const db = new Database();
try {
  const result = await refreshPayrollProjection(db,{networkId,actorId});
  if (result.state === 'published') console.log(JSON.stringify(result));
} catch (error) {
  console.error(JSON.stringify({event:'payroll_projection_failed',code:error.code ?? 'PAYROLL_PROJECTION_FAILED'}));
  process.exitCode = 1;
} finally {
  await db.close();
}
