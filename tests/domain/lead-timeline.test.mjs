import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Database} from '../../modules/domain/store.mjs';
import {actorContext,authorizeEdit,authorizeLifecycleEdit} from '../../modules/domain/access/auth.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {readLeadTimeline,parseTimelineQuery} from '../../modules/domain/crm/lead-timeline.mjs';
import {leadCreate,leadTransition} from '../../modules/domain/crm/clients.mjs';

test('timeline validates cursor and pagination without accepting extra filters',()=>{
 assert.deepEqual(parseTimelineQuery(new URLSearchParams()),{limit:50,cursor:null});
 for(const value of ['limit=0','limit=101','limit=2&limit=3','q=private','cursor=bad!'])assert.throws(()=>parseTimelineQuery(new URLSearchParams(value)));
 const cursor={at:'2026-09-12T00:00:00.000Z',id:'messages:123'};
 assert.deepEqual(parseTimelineQuery(new URLSearchParams({cursor:Buffer.from(JSON.stringify(cursor)).toString('base64url')})).cursor,cursor);
 assert.throws(()=>authorizeEdit({superuser:true},'leads',{stage_id:'1'}),{code:'COMMAND_REQUIRED'});
 for(const handle of ['lifecycle_states','lifecycle_transitions']){
  assert.throws(()=>authorizeLifecycleEdit(handle,{entity_kind:'lead'}),{code:'COMMAND_REQUIRED'});
  assert.throws(()=>authorizeLifecycleEdit(handle,{entity_kind:'visit'},{entity_kind:'lead'}),{code:'COMMAND_REQUIRED'});
  assert.doesNotThrow(()=>authorizeLifecycleEdit(handle,{name:'Визит'},{entity_kind:'visit'}));
 }
});

test('lead timeline interleaves facts with stable cursor and enforces branch, module and thread ownership',{skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
 const db=new Database(),f=JSON.parse(fs.readFileSync('.runtime/test-fixture.json','utf8')),rollback=new Error('timeline test rollback');
 try{
  await assert.rejects(db.transaction(async tx=>{
   const actor=await actorContext(tx,f.adminId,f.networkId);
   const source=(await tx.list('channels',{where:{active:'true'}}))[0],connection=(await tx.list('integration_connections'))[0];
   assert.ok(connection);
   const {lead}=await leadCreate(tx,actor,{fullName:'TEST timeline',branchId:f.branchA,sourceId:source.recordID});
   const other=await tx.create('clients',{full_name:'TEST other private client',active:true});
   const own=await tx.create('communication_threads',{client_id:lead.client_id,connection_id:connection.recordID,channel_code:'whatsapp',external_thread_id:'test-timeline-'+lead.recordID});
   const foreign=await tx.create('communication_threads',{client_id:other.recordID,connection_id:connection.recordID,channel_code:'whatsapp',external_thread_id:'test-timeline-foreign-'+lead.recordID});
   await tx.update('leads',lead.recordID,{communication_thread_ids:[own.recordID,foreign.recordID]});
   const at='2026-09-12T00:00:00.000Z';
   for(let i=0;i<3;i++)await tx.create('messages',{client_id:lead.client_id,thread_id:own.recordID,direction:i%2?'out':'in',text:'TEST '+i,occurred_at:at,state:'delivered'});
   await tx.create('messages',{client_id:other.recordID,thread_id:foreign.recordID,direction:'in',text:'MUST NOT LEAK',occurred_at:at,state:'delivered'});
   await tx.create('calls',{connection_id:connection.recordID,external_call_id:'test-timeline-call-'+lead.recordID,lead_id:lead.recordID,client_id:lead.client_id,direction:'in',started_at:at});
   for(const handle of ['visits','sales']){
    const template=(await tx.list(handle,{where:{branch_id:f.branchA},limit:1}))[0];assert.ok(template,handle+' fixture');
    const data=Object.fromEntries(tx.module(handle).definition.fields.filter(field=>template[field.name]!==undefined).map(field=>[field.name,template[field.name]]));
    await tx.create(handle,{...data,client_id:lead.client_id,lead_id:lead.recordID,...(handle==='sales'?{number:'TEST-timeline-'+lead.recordID}:{})});
   }
   const target=(await tx.list('lifecycle_states',{where:{entity_kind:'lead',active:'true'}})).find(s=>s.recordID!==lead.stage_id);assert.ok(target);
   await tx.update('leads',lead.recordID,{stage_id:target.recordID},{audit:true});
   const note=await leadTransition(tx,actor,{mode:'add_note',leadId:lead.recordID,text:'  TEST internal note  '});
   assert.equal(note.note.body,'TEST internal note');
   const open=await tx.create('sales_tasks',{title:'TEST open task',lead_id:lead.recordID,client_id:lead.client_id,branch_id:f.branchA});
   const done=await tx.create('sales_tasks',{title:'TEST completed task',lead_id:lead.recordID,client_id:lead.client_id,branch_id:f.branchA,done_at:at});
   const foreignTask=await tx.create('sales_tasks',{title:'MUST NOT LEAK',lead_id:lead.recordID,client_id:lead.client_id,branch_id:f.branchB});
   const params=cursor=>new URLSearchParams({networkId:f.networkId,limit:'2',...(cursor?{cursor}:{})});
   const all=[];let cursor;
   do{const page=await readLeadTimeline(tx,actor,lead.recordID,params(cursor));all.push(...page.events);cursor=page.nextCursor;}while(cursor);
   assert.equal(all.length,10);assert.equal(new Set(all.map(e=>e.id)).size,10);
   assert.deepEqual(new Set(all.map(e=>e.kind)),new Set(['messages','calls','visits','sales','stage_changed','lead_created','lead_note','sales_tasks']));
   assert.equal(JSON.stringify(all).includes('MUST NOT LEAK'),false);
   const viewer={...actor,superuser:false,branches:[f.branchA],access:{...emptyAccess(),readableModules:['leads','lifecycle_states']}};
   const limited=await readLeadTimeline(tx,viewer,lead.recordID,new URLSearchParams());assert.deepEqual(new Set(limited.events.map(e=>e.kind)),new Set(['stage_changed','lead_created','lead_note']));
   assert.deepEqual(limited.openTasks,[]);
   const taskViewer={...viewer,access:{...viewer.access,readableModules:[...viewer.access.readableModules,'sales_tasks']}};
   const taskPage=await readLeadTimeline(tx,taskViewer,lead.recordID,new URLSearchParams());
   assert.deepEqual(taskPage.openTasks.map(t=>t.recordID),[open.recordID]);
   assert.equal(taskPage.events.some(e=>e.id==='sales_tasks:'+done.recordID),true);
   assert.equal(JSON.stringify(taskPage).includes(foreignTask.recordID),false);
   await assert.rejects(readLeadTimeline(tx,{...viewer,branches:[f.branchB]},lead.recordID,new URLSearchParams()),{code:'NOT_FOUND'});
   throw rollback;
  },{actorId:f.adminId,networkId:f.networkId}),e=>e===rollback);
 }finally{await db.close();}
});
