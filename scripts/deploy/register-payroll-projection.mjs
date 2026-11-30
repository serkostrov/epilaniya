import {parseArgs} from 'node:util';
import {Database} from '../../modules/domain/store.mjs';
import {actorContext} from '../../modules/domain/access/auth.mjs';
import {payrollMonth} from '../../modules/domain/payroll/payroll-service-projection.mjs';
import {registerPayrollProjection} from '../../modules/domain/payroll/payroll-projection-tracking.mjs';
import {requireThat} from '../../modules/domain/errors.mjs';

const {values} = parseArgs({options:{
  'network-id':{type:'string'}, 'actor-id':{type:'string'}, month:{type:'string'},
}});
const {from} = payrollMonth(values.month + '-01');
const actorId = values['actor-id'], networkId = values['network-id'];
requireThat([actorId,networkId].every(id => /^[1-9]\d{0,18}$/.test(id ?? '') && BigInt(id) <= 9223372036854775807n),
  'PAYROLL_PROJECTION_REGISTRY_INVALID','Укажите ID сети и администратора');
const db = new Database();
try {
  await db.transaction(async tx => {
    const actor = await actorContext(tx,actorId,networkId);
    requireThat(actor.superuser,'ROLE_FORBIDDEN','Регистрацию выполняет администратор',403);
    await registerPayrollProjection(tx,from);
  },{actorId,networkId});
  console.log(JSON.stringify({registered:from}));
} finally {
  await db.close();
}
