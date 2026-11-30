import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {definitions,blueprint} from '../../modules/domain/config.mjs';
import {Database} from '../../modules/domain/store.mjs';
import {migrate} from '../../modules/domain/migrate.mjs';
import {seedBookingProof} from '../../tests/fixtures/booking-workspace-seed.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {clientHandlers} from '../../modules/domain/crm/clients.mjs';
import {bookingHandlers} from '../../modules/domain/visits/booking.mjs';
import {financeHandlers} from '../../modules/domain/finance/finance.mjs';
import {randomUUID} from 'node:crypto';
import {actorContext} from '../../modules/domain/access/auth.mjs';
import {readVisitPaymentContext} from '../../modules/domain/visits/visit-payment-context.mjs';

const dsn=process.env.BOOKING_PROOF_DSN;
assert.equal(dsn,'postgres://bookingproof@127.0.0.1:53678/postgres');
const proofRoot=fs.realpathSync(process.env.EPILANIYA_RUNTIME_ROOT??'');
assert.ok(proofRoot.startsWith('/private/tmp/epilaniya-booking-proof-'),'Use a separate disposable runtime directory');
const registry={namespaceID:'1',roles:{owner:'1'},modules:Object.fromEntries(Object.entries(definitions).map(([handle,definition],i)=>[handle,{moduleID:String(i+100),table:'compose_record',fields:definition.fields}]))};
const name=`proof_${randomUUID().replaceAll('-','')}`;
const control=new pg.Client({connectionString:dsn});
await control.connect();
try {
 const directory=(await control.query('SHOW data_directory')).rows[0].data_directory;
 assert.equal(fs.realpathSync(directory),fs.realpathSync(path.join(proofRoot,'pgdata')),'The server must belong to this disposable cluster');
 await control.query(`CREATE DATABASE ${name}`);
} finally { await control.end(); }
const db=new Database({dsn:dsn.replace('/postgres',`/${name}`),registry});
try {
 await db.pool.query(`CREATE TABLE compose_record (id bigint PRIMARY KEY,rel_module bigint NOT NULL,rel_namespace bigint NOT NULL,revision integer NOT NULL,meta jsonb NOT NULL DEFAULT '{}',owned_by bigint,created_at timestamptz,created_by bigint,updated_at timestamptz,updated_by bigint,deleted_at timestamptz,deleted_by bigint,archived_at timestamptz,"values" jsonb NOT NULL)`);
 await db.pool.query(`CREATE TABLE users (id bigint PRIMARY KEY,name text,email text,deleted_at timestamptz,suspended_at timestamptz); CREATE TABLE roles (id bigint PRIMARY KEY,handle text,name text,meta jsonb,updated_at timestamptz,created_at timestamptz,archived_at timestamptz,deleted_at timestamptz); CREATE TABLE role_members (rel_role bigint,rel_resource text); CREATE TABLE labels (kind text,rel_resource bigint,name text,value jsonb); INSERT INTO users(id,name,email) VALUES (1,'Synthetic admin','proof@example.invalid'); INSERT INTO roles(id,handle,name) VALUES(1,'super-admin','Synthetic admin'); INSERT INTO role_members VALUES(1,'corteza::system:user/1')`);
 await migrate(db);
 const f=await seedBookingProof(db);
 let allowed=blueprint.workflows.map(w=>w.code);
 const engine=new Engine(db,{...clientHandlers,...bookingHandlers,...financeHandlers},{resolveActions:async()=>allowed});
 const run=(code,request,key=randomUUID())=>engine.execute(code,f.adminId,{networkId:f.networkId,...request},key);
 const check=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body.result;};
 const scope=fn=>db.transaction(fn,{actorId:f.adminId,networkId:f.networkId});
 await scope(async tx=>{const offer=(await tx.list('service_offers',{where:{service_id:f.serviceId,branch_id:f.branchA}}))[0];await tx.update('service_offers',offer.recordID,{price_minor:'50000'});});
 async function prepare(day){
  const client=check(await run('WF-01',{fullName:`Synthetic ${randomUUID()}`,sourceId:f.channelId})).client;
  const pkg=check(await run('WF-08',{clientId:client.recordID,branchId:f.branchA,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'package',productTemplateId:f.productId}],payment:{cashAccountId:f.accountA,categoryId:f.incomeCategoryId,amountMinor:'25000'}}));
  const unit=(await scope(tx=>tx.list('client_product_units',{where:{client_product_id:pkg.products[0].recordID}})))[0];
  const visit=check(await run('WF-04',{clientId:client.recordID,branchId:f.branchA,employeeId:f.employeeId,sourceId:f.channelId,resourceId:f.resourceId,startsAt:new Date(Date.parse(f.startsAt)+day*86400000).toISOString(),items:[{serviceId:f.serviceId},{serviceId:f.serviceId,clientProductUnitId:unit.recordID}],policyId:f.bookingPolicyId}));
  const edited=check(await run('WF-05',{mode:'edit_items',visitId:visit.visit.recordID,expectedRevision:visit.visit.revision,items:[{serviceId:f.serviceId},{serviceId:f.serviceId,clientProductUnitId:unit.recordID}]}));assert.equal(edited.visit.recordID,visit.visit.recordID);
  const moved=check(await run('WF-05',{mode:'move',visitId:visit.visit.recordID,expectedRevision:edited.visit.revision,startsAt:new Date(Date.parse(visit.visit.starts_at)+7200000).toISOString(),policyId:f.bookingPolicyId}));assert.equal(moved.visit.recordID,visit.visit.recordID);
  const sale=check(await run('WF-08',{visitId:visit.visit.recordID,expectedRevision:moved.visit.revision,clientId:client.recordID,branchId:f.branchA,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'service',serviceId:f.serviceId,visitItemId:edited.items[0].recordID}],payment:{cashAccountId:f.accountA,categoryId:f.incomeCategoryId,amountMinor:'20000'}}));
  const before=await scope(tx=>tx.get('visits',visit.visit.recordID));
  const arrived=check(await run('WF-06',{mode:'attendance',visitId:before.recordID,expectedRevision:before.revision,stateId:f.states.arrived}));
  assert.equal(arrived.deliveries.length,0);
  assert.equal((await scope(tx=>tx.get('receivables',sale.receivables[0].recordID))).outstanding_minor,'30000');
  return{client,unit,visit:arrived.visit,sale};
 }
 const good=await prepare(1),bad=await prepare(3);
 console.log(JSON.stringify({step:'scenario-prepared',synthetic:true,debtMinor:'30000',arrivalDeliveries:0}));
 if(process.env.BOOKING_PROOF_EXECUTE==='1'){
  const req={mode:'complete_services',visitId:good.visit.recordID,expectedRevision:good.visit.revision},key=randomUUID();
  const preContext=await scope(async tx=>{const actor=await actorContext(tx,f.adminId,f.networkId);actor.allowedActions=['WF-05','WF-06'];return readVisitPaymentContext(tx,actor,good.visit.recordID);});assert.equal(preContext.visitRevision,good.visit.revision);assert.equal(preContext.serviceCompletion.canComplete,true);assert.equal(preContext.serviceCompletion.completed,false);
  const done=check(await run('WF-06',req,key));assert.equal(done.deliveries.length,2);assert.equal(done.visit.state_id,good.visit.state_id);assert.equal(done.visit.revision,good.visit.revision+1);
  const context=await scope(async tx=>{const actor=await actorContext(tx,f.adminId,f.networkId);actor.allowedActions=['WF-05','WF-06'];return readVisitPaymentContext(tx,actor,good.visit.recordID);});
  assert.equal(context.visitRevision,done.visit.revision);assert.equal(context.serviceCompletion.completed,true);assert.equal(context.serviceCompletion.canComplete,false);assert.equal(context.serviceCompletion.lines.length,2);assert.ok(context.serviceCompletion.lines.every(line=>line.state==='delivered'));
  const limitedContext=await scope(async tx=>{const actor=await actorContext(tx,f.adminId,f.networkId);actor.superuser=false;actor.allowedActions=['WF-06'];actor.access={readableModules:Object.keys(definitions).filter(key=>key!=='sale_items'),editableModules:[],operations:[],allBranches:true,ownEmployeeOnly:false,allEmployees:true};return readVisitPaymentContext(tx,actor,good.visit.recordID);});
  assert.equal(limitedContext.serviceCompletion,null);
  const replay=await run('WF-06',req,key);assert.equal(replay.status,200);assert.equal(replay.replayed,true);assert.deepEqual(replay.body.result,done);
  allowed=allowed.filter(code=>code!=='WF-06');await assert.rejects(()=>run('WF-06',req,key),{code:'ROLE_FORBIDDEN'});allowed=blueprint.workflows.map(w=>w.code);
  const stale=await run('WF-06',req);assert.equal(stale.status,409);assert.equal(stale.body.error.code,'REVISION_CONFLICT');
  const repeated=await run('WF-06',{...req,expectedRevision:done.visit.revision});assert.equal(repeated.status,409);assert.equal(repeated.body.error.code,'VISIT_ALREADY_DELIVERED');
  const read=await scope(async tx=>({deliveries:await tx.list('service_deliveries',{where:{visit_id:good.visit.recordID}}),movements:await tx.list('product_movements',{where:{unit_id:good.unit.recordID,kind:'consume'}}),unit:await tx.get('client_product_units',good.unit.recordID),debt:await tx.get('receivables',good.sale.receivables[0].recordID)}));
  assert.equal(read.deliveries.length,2);assert.equal(read.movements.length,1);assert.equal(read.unit.remaining_quantity,'2.0000');assert.equal(read.debt.outstanding_minor,'30000');
  await scope(tx=>tx.update('client_product_units',bad.unit.recordID,{remaining_quantity:'0'}));
  const errorReq={mode:'complete_services',visitId:bad.visit.recordID,expectedRevision:bad.visit.revision},errorKey=randomUUID();
  const failed=await run('WF-06',errorReq,errorKey);assert.equal(failed.status,409);assert.equal(failed.body.error.code,'PRODUCT_EXHAUSTED');
  const failReplay=await run('WF-06',errorReq,errorKey);assert.equal(failReplay.replayed,true);assert.deepEqual(failReplay.body,failed.body);
  const rollback=await scope(async tx=>({visit:await tx.get('visits',bad.visit.recordID),deliveries:await tx.list('service_deliveries',{where:{visit_id:bad.visit.recordID}}),movements:await tx.list('product_movements',{where:{unit_id:bad.unit.recordID,kind:'consume'}}),unit:await tx.get('client_product_units',bad.unit.recordID),debt:await tx.get('receivables',bad.sale.receivables[0].recordID)}));
  assert.equal(rollback.visit.revision,bad.visit.revision);assert.equal(rollback.deliveries.length,0);assert.equal(rollback.movements.length,0);assert.equal(rollback.unit.remaining_quantity,'0');assert.equal(rollback.debt.outstanding_minor,'30000');
  const refund=await run('WF-11',{saleId:good.sale.sale.recordID,reason:'Synthetic delivered refund',items:[{saleItemId:good.sale.items[0].recordID,quantity:'1'}]});assert.equal(refund.status,409);
  assert.equal((await scope(tx=>tx.list('refunds',{where:{sale_id:good.sale.sale.recordID}}))).length,0);
  const payment=check(await run('WF-09',{clientId:good.client.recordID,saleId:good.sale.sale.recordID,visitId:good.visit.recordID,cashAccountId:f.accountA,categoryId:f.incomeCategoryId,amountMinor:'30000'}));assert.equal((await scope(tx=>tx.get('receivables',good.sale.receivables[0].recordID))).outstanding_minor,'0');
  const paidVisit=await scope(tx=>tx.get('visits',good.visit.recordID));
  const reversed=check(await run('WF-09',{mode:'payment_reversal',clientId:good.client.recordID,visitId:good.visit.recordID,moneyMovementId:payment.movement.recordID,expectedRevision:paidVisit.revision,expectedMovementRevision:payment.movement.revision,reason:'Synthetic reversal'}));assert.equal(reversed.movement.reverses_id,payment.movement.recordID);assert.equal((await scope(tx=>tx.get('receivables',good.sale.receivables[0].recordID))).outstanding_minor,'30000');
  assert.equal((await scope(tx=>tx.list('sales',{where:{visit_id:good.visit.recordID}}))).length,1);
  const restored=check(await run('WF-10',{mode:'restore',productId:good.unit.client_product_id,movementId:read.movements[0].recordID,reason:'Synthetic restore'}));assert.equal(restored.reversal.reverses_id,read.movements[0].recordID);assert.equal((await scope(tx=>tx.get('client_product_units',good.unit.recordID))).remaining_quantity,'3.0000');
  console.log(JSON.stringify({contextRestrictedSaleItems:true,editAndMove:true,paymentAndReversal:true,linkedRestore:true,freshContext:true,replayAuthorization:true,deliveredRefundRejected:true,step:'scenario-passed',deliveries:2,consumes:1,debtMinor:'30000',replay:true,staleRejected:true,duplicateRejected:true,rollback:true,errorReplay:true}));
 }
} finally { await db.close(); }
