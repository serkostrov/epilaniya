/** Configure only the isolated server TEST widget and Tilda source. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {ROOT} from '../../modules/domain/config.mjs';
import {Database} from '../../modules/domain/store.mjs';

const apply=process.argv[2]==='--apply-approved';
assert.ok(apply||process.argv[2]==='--dry-run','Use --dry-run or --apply-approved');
const runtime=path.join(ROOT,'.runtime');
const read=(name)=>JSON.parse(fs.readFileSync(path.join(runtime,name),'utf8'));
const fixture=read('test-fixture.json');
const widgetActor=read('epilaniya-widget-tilda-test-state.json');
const formActor=read('epilaniya-tilda-form-test-state.json');
assert.equal(widgetActor.stage,'complete');
assert.equal(formActor.stage,'complete');
const branchIds=[fixture.branchA,fixture.branchB];
const origin='https://epilaniya.ru';
const frameOrigin='https://crm.epilaniya.ru';
const slug='epilaniya-demo';
const savePrivate=(name,value)=>{
  const target=path.join(runtime,name),temp=target+'.tmp';
  fs.writeFileSync(temp,typeof value==='string'?value:JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
  fs.renameSync(temp,target);
  fs.chmodSync(target,0o600);
};
const db=new Database();
try{
  if(apply){
    const before=await db.transaction(async tx=>({
      network:await tx.get('networks',fixture.networkId),
      branches:await tx.list('branches',{limit:20}),
      channels:await tx.list('channels',{limit:100}),
      links:await tx.list('booking_links',{limit:100}),
      employees:await tx.list('employees',{limit:100}),
      assignments:await tx.list('employee_branches',{limit:100}),
    }),{networkId:fixture.networkId});
    assert.match(before.network.code,/^TEST_/);
    const snapshot=path.join(runtime,'snapshots/tilda-test-config-before.json');
    if(!fs.existsSync(snapshot)){
      fs.mkdirSync(path.dirname(snapshot),{recursive:true});
      savePrivate('snapshots/tilda-test-config-before.json',before);
    }
  }
  const result=await db.transaction(async tx=>{
    const network=await tx.get('networks',fixture.networkId);
    assert.match(network.code,/^TEST_/);
    for(const id of branchIds)assert.equal((await tx.get('branches',id)).active,true);
    assert.equal((await tx.get('services',fixture.serviceId)).active,true);
    const testEmployee=await tx.get('employees',fixture.employeeId);
    const testPosition=await tx.get('positions',testEmployee.position_id);
    assert.match(testPosition.code,/^TEST_/);
    const policy=await tx.get('booking_policies',fixture.bookingPolicyId);
    assert.equal(policy.publication_state,'published');
    assert.equal(policy.slot_step_minutes,'15');
    const sources={};
    for(const [kind,code,name] of [['widget','TEST_TILDA_WIDGET','TEST — виджет Tilda'],['form','TEST_TILDA_FORM','TEST — форма Tilda']]){
      const old=await tx.list('channels',{where:{code},limit:2});
      assert.ok(old.length<=1,`duplicate ${code}`);
      sources[kind]=old[0]??(apply?await tx.create('channels',{code,name,group_name:'TEST — Tilda',is_direct:false,is_unknown:false,active:true},{audit:true}):null);
      if(old[0])assert.equal(old[0].name,name);
    }
    const actors={};
    for(const [kind,identity,branches] of [['widget',widgetActor,branchIds],['form',formActor,[fixture.branchA]]]){
      const rows=await tx.list('employees',{where:{user_id:identity.userID},limit:2});
      assert.ok(rows.length<=1,`duplicate ${kind} employee`);
      const employee=rows[0]??(apply?await tx.create('employees',{user_id:identity.userID,full_name:`TEST — ${kind} Tilda`,position_id:testPosition.recordID,status:'active'},{audit:true}):null);
      if(employee){assert.equal(employee.status,'active');actors[kind]=employee.recordID;}
      for(const branchId of branches){
        const assignments=employee?await tx.list('employee_branches',{where:{employee_id:employee.recordID,branch_id:branchId},limit:2}):[];
        assert.ok(assignments.length<=1);
        if(assignments.length){assert.equal(assignments[0].active,true);assert.equal(assignments[0].can_receive_visits,false);}
        else if(apply)await tx.create('employee_branches',{employee_id:employee.recordID,branch_id:branchId,valid_from:new Date().toISOString().slice(0,10),can_receive_visits:false,active:true},{audit:true});
      }
    }
    const existing=await tx.list('booking_links',{where:{slug},limit:2});
    assert.ok(existing.length<=1,'duplicate widget slug');
    const widget={published:true,title:'ТЕСТ — онлайн-запись',branchIds,serviceIds:[fixture.serviceId],origins:[origin,frameOrigin],frameOrigin,testMode:true,legalReady:false,consents:[{id:'test_data',text:'Согласен на обработку вымышленных данных для тестовой записи',required:true}]};
    let link=existing[0]??(apply?await tx.create('booking_links',{slug,name:'TEST — Tilda онлайн-запись',channel_id:sources.widget.recordID,booking_policy_id:fixture.bookingPolicyId,active:true,form_config_json:{widget}},{audit:true}):null);
    if(existing[0]){
      assert.equal(existing[0].channel_id,sources.widget.recordID);
      assert.equal(existing[0].booking_policy_id,fixture.bookingPolicyId);
      const prior={...widget,origins:[origin]};
      if(apply&&existing[0].form_config_json?.widget?.origins?.length===1){
        assert.deepEqual(existing[0].form_config_json.widget,prior);
        link=await tx.update('booking_links',existing[0].recordID,{form_config_json:{widget}},{expectedRevision:existing[0].revision,audit:true});
      }
      else assert.deepEqual(existing[0].form_config_json?.widget,widget);
      assert.equal(existing[0].active,true);
    }
    return {networkId:fixture.networkId,branchIds,serviceId:fixture.serviceId,bookingPolicyId:fixture.bookingPolicyId,actorIds:{widget:widgetActor.userID,form:formActor.userID},employeeIds:actors,sourceIds:Object.fromEntries(Object.entries(sources).map(([kind,source])=>[kind,source?.recordID??null])),linkId:link?.recordID??null,origin,frameOrigin,slug,testMode:true};
  },{networkId:fixture.networkId,actorId:fixture.adminId});
  if(apply){
    const binding={widgets:[{id:slug,networkId:fixture.networkId,machineActorId:widgetActor.userID}]};
    const existingBinding=path.join(runtime,'public-booking-bindings.json');
    if(fs.existsSync(existingBinding))assert.deepEqual(read('public-booking-bindings.json'),binding);
    else savePrivate('public-booking-bindings.json',binding);
    const secret=path.join(runtime,'widget-session-secret');
    if(!fs.existsSync(secret))savePrivate('widget-session-secret',randomBytes(32).toString('hex')+'\n');
    const widgetEnv=path.join(runtime,'widget.env');
    const env=`WIDGET_ID=${slug}\nWIDGET_API_ORIGIN=${frameOrigin}\n`;
    if(fs.existsSync(widgetEnv))assert.equal(fs.readFileSync(widgetEnv,'utf8'),env);
    else savePrivate('widget.env',env);
    if(fs.existsSync(path.join(runtime,'tilda-test-config-state.json')))assert.deepEqual(read('tilda-test-config-state.json'),result);
    else savePrivate('tilda-test-config-state.json',result);
  }
  console.log(JSON.stringify({dryRun:!apply,...result}));
}finally{await db.close();}
