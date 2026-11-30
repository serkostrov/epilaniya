import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {clientHandlers} from '../../modules/domain/crm/clients.mjs';
import {bookingHandlers} from '../../modules/domain/visits/booking.mjs';
import {financeHandlers} from '../../modules/domain/finance/finance.mjs';
import {seedTest} from '../../scripts/seed-test.mjs';

const enabled=process.env.EPILANIYA_LIVE_TESTS==='1';
let db,f;
const handlers={...clientHandlers,...bookingHandlers,...financeHandlers};

before(async()=>{if(enabled){db=new Database();f=await seedTest(db);}});
after(async()=>{if(db)await db.close();});

const check=(response,status=200)=>{assert.equal(response.status,status,JSON.stringify(response));return response.body.result;};
const failure=(response,status,code)=>{assert.equal(response.status,status,JSON.stringify(response));assert.equal(response.body.error.code,code,JSON.stringify(response));return response.body;};

// Keep every scenario in one real PostgreSQL transaction and deliberately roll
// it back after assertions. The handlers, Engine savepoints and native-backed
// store are still exercised, while no scenario facts remain in the TEST scope.
async function rollbackScenario(fn){
 const marker=new Error('acceptance rollback');
 try{await db.transaction(async tx=>{
  const engine=new Engine({transaction:cb=>cb(tx)},handlers);
  const run=(code,request,key=randomUUID())=>engine.execute(code,f.adminId,{networkId:f.networkId,...request},key);
  await fn({tx,run});
  throw marker;
 },{actorId:f.adminId,networkId:f.networkId});}catch(error){if(error!==marker)throw error;}
}

async function client(run){return check(await run('WF-01',{fullName:`TEST action scenario ${randomUUID()}`,sourceId:f.channelId})).client;}

async function freeSlot(tx,day){
 const base=new Date(Date.parse(f.startsAt)+day*86400000),end=new Date(base.getTime()+86400000);
 const row=await tx.query('SELECT max(ends_at) AS end FROM epilaniya_slot_locks WHERE network_id=$1 AND starts_at>=$2 AND starts_at<$3',[f.networkId,base.toISOString(),end.toISOString()]);
 return new Date(Math.max(base.getTime(),Date.parse(row.rows[0].end)||0)+3600000).toISOString();
}

test('WF-05 moves and cancels a visit, replays both commands, and rejects a terminal visit',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const c=await client(run),created=check(await run('WF-04',{clientId:c.recordID,branchId:f.branchA,employeeId:f.employeeId,resourceId:f.resourceId,startsAt:await freeSlot(tx,1),items:[{serviceId:f.serviceId}],policyId:f.bookingPolicyId}));
 const moveKey=randomUUID(),moveRequest={visitId:created.visit.recordID,mode:'move',startsAt:await freeSlot(tx,2),branchId:f.branchA,employeeId:f.employeeId,resourceId:f.resourceId,policyId:f.bookingPolicyId};
 const moved=check(await run('WF-05',moveRequest,moveKey));assert.equal(moved.visit.starts_at,moveRequest.startsAt);
 const moveReplay=await run('WF-05',moveRequest,moveKey);check(moveReplay);assert.equal(moveReplay.replayed,true);
 const cancelKey=randomUUID(),cancelRequest={visitId:created.visit.recordID,mode:'cancel',stateId:f.states.cancelled,actionCode:'cancel',expectedRevision:moved.visit.revision,reason:'TEST отмена после переноса'};
 const cancelled=check(await run('WF-05',cancelRequest,cancelKey));assert.equal(cancelled.visit.state_id,f.states.cancelled);
 const cancelReplay=await run('WF-05',cancelRequest,cancelKey);check(cancelReplay);assert.equal(cancelReplay.replayed,true);
 const terminal=await run('WF-05',{...moveRequest,startsAt:await freeSlot(tx,3)},randomUUID());failure(terminal,409,'VISIT_TERMINAL');
}));

test('WF-07 creates a visit series, replays it, and atomically rejects an overlapping series',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const c=await client(run),startsAtList=[await freeSlot(tx,1),await freeSlot(tx,3),await freeSlot(tx,5)];
 const request={clientId:c.recordID,branchId:f.branchA,employeeId:f.employeeId,resourceId:f.resourceId,items:[{serviceId:f.serviceId}],policyId:f.bookingPolicyId,startsAtList};
 const key=randomUUID(),created=check(await run('WF-07',request,key));assert.equal(created.series.occurrences,'3');assert.equal(created.visits.length,3);assert.deepEqual(created.visits.map(x=>x.visit.starts_at),[...startsAtList].sort());
 const replay=await run('WF-07',request,key);check(replay);assert.equal(replay.replayed,true);
 const conflictClient=await client(run),conflictStart=await freeSlot(tx,7),conflictRequest={...request,clientId:conflictClient.recordID,startsAtList:[conflictStart,new Date(Date.parse(conflictStart)+15*60000).toISOString()]};
 const beforeSeries=await tx.list('booking_series',{where:{client_id:conflictClient.recordID}}),beforeVisits=await tx.list('visits',{where:{client_id:conflictClient.recordID}});
 const conflict=await run('WF-07',conflictRequest,randomUUID());failure(conflict,409,'SLOT_CONFLICT');
 assert.equal((await tx.list('booking_series',{where:{client_id:conflictClient.recordID}})).length,beforeSeries.length);
 assert.equal((await tx.list('visits',{where:{client_id:conflictClient.recordID}})).length,beforeVisits.length);
}));

test('WF-10 consumes a package unit, restores it once, expires the product, and rejects duplicate adjustments',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const c=await client(run),sale=check(await run('WF-08',{clientId:c.recordID,branchId:f.branchA,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'package',productTemplateId:f.productId}],salesPolicyId:f.salesPolicyId,accountingPolicyId:f.accountingPolicyId}));
 const product=sale.products[0],unit=(await tx.list('client_product_units',{where:{client_product_id:product.recordID}}))[0];
 const visit=check(await run('WF-04',{clientId:c.recordID,branchId:f.branchA,employeeId:f.employeeId,resourceId:f.resourceId,startsAt:await freeSlot(tx,4),items:[{serviceId:f.serviceId,clientProductUnitId:unit.recordID}],policyId:f.bookingPolicyId,purpose:'existing_product'}));
 const delivered=check(await run('WF-06',{visitId:visit.visit.recordID,stateId:f.states.completed,actionCode:'complete'}));assert.equal(delivered.deliveries.length,1);
 const consumed=(await tx.list('product_movements',{where:{unit_id:unit.recordID,kind:'consume'}}))[0];assert.ok(consumed);assert.equal((await tx.get('client_product_units',unit.recordID)).remaining_quantity,'2.0000');
 const restoreKey=randomUUID(),restoreRequest={productId:product.recordID,mode:'restore',movementId:consumed.recordID,reason:'TEST восстановление списанной процедуры'};
 const restored=check(await run('WF-10',restoreRequest,restoreKey));assert.equal(restored.reversal.reverses_id,consumed.recordID);assert.equal((await tx.get('client_product_units',unit.recordID)).remaining_quantity,'3.0000');
 const restoreReplay=await run('WF-10',restoreRequest,restoreKey);check(restoreReplay);assert.equal(restoreReplay.replayed,true);
 const duplicateRestore=await run('WF-10',restoreRequest,randomUUID());failure(duplicateRestore,422,'ALREADY_RESTORED');
 await tx.update('client_products',product.recordID,{expires_at:new Date(Date.now()-60000).toISOString()});
 const expireKey=randomUUID(),expireRequest={productId:product.recordID,mode:'expire',reason:'TEST завершение срока продукта'};
 const expired=check(await run('WF-10',expireRequest,expireKey));assert.equal(expired.product.state,'expired');assert.equal((await tx.get('client_product_units',unit.recordID)).remaining_quantity,'0');
 const expireReplay=await run('WF-10',expireRequest,expireKey);check(expireReplay);assert.equal(expireReplay.replayed,true);
 const duplicateExpire=await run('WF-10',expireRequest,randomUUID());failure(duplicateExpire,422,'PRODUCT_STATE_CONFLICT');
}));

test('WF-12 recalculates metrics from actual sale and payment facts, replays, and rejects an unknown client',{skip:!enabled},()=>rollbackScenario(async({run})=>{
 const c=await client(run);
 const sale=check(await run('WF-08',{clientId:c.recordID,branchId:f.branchA,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'service',serviceId:f.serviceId}],salesPolicyId:f.salesPolicyId,accountingPolicyId:f.accountingPolicyId}));
 check(await run('WF-09',{clientId:c.recordID,saleId:sale.sale.recordID,cashAccountId:f.accountA,categoryId:f.incomeCategoryId,policyId:f.salesPolicyId,amountMinor:'6000'}));
 const key=randomUUID(),metrics=check(await run('WF-12',{clientId:c.recordID},key));
 assert.equal(metrics.metrics.sold_minor,'10000');assert.equal(metrics.metrics.paid_minor,'6000');assert.equal(metrics.metrics.outstanding_minor,'4000');assert.equal(metrics.metrics.unallocated_credit_minor,'0');assert.equal(metrics.metrics.balance_minor,'-4000');
 const replay=await run('WF-12',{clientId:c.recordID},key);check(replay);assert.equal(replay.replayed,true);
 const missing=await run('WF-12',{clientId:'999999999'},randomUUID());failure(missing,404,'NOT_FOUND');
}));

test('WF-30 posts expense and transfer, replays both, and rejects invalid amount/account',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const expenseKey=randomUUID(),expenseRequest={mode:'expense',cashAccountId:f.accountA,categoryId:f.expenseCategoryId,channelId:f.channelId,amountMinor:'1250',occurredAt:new Date().toISOString(),incurredAt:new Date().toISOString(),note:'TEST расход'};
 const expense=check(await run('WF-30',expenseRequest,expenseKey));assert.equal(expense.expense.amount_minor,'1250');assert.equal(expense.movement.kind,'expense');
 const expenseReplay=await run('WF-30',expenseRequest,expenseKey);check(expenseReplay);assert.equal(expenseReplay.replayed,true);
 const transferKey=randomUUID(),transferRequest={mode:'transfer',cashAccountId:f.accountA,destinationAccountId:f.accountB,categoryId:f.transferCategoryId,amountMinor:'2250',occurredAt:new Date().toISOString(),note:'TEST перемещение'};
 const transfer=check(await run('WF-30',transferRequest,transferKey));assert.equal(transfer.expense,undefined);assert.equal(transfer.movement.kind,'transfer');assert.equal(transfer.movement.destination_account_id,f.accountB);
 const transferReplay=await run('WF-30',transferRequest,transferKey);check(transferReplay);assert.equal(transferReplay.replayed,true);
 const zero=await run('WF-30',{...expenseRequest,amountMinor:'0'},randomUUID());failure(zero,422,'POSITIVE_REQUIRED');
 const sameAccount=await run('WF-30',{...transferRequest,destinationAccountId:f.accountA},randomUUID());failure(sameAccount,422,'TRANSFER_ACCOUNT_MISMATCH');
 const operationMovements=await tx.list('money_movements',{where:{operation_id:zero.body.operationId}});assert.equal(operationMovements.length,0);
}));
