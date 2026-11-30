/** Enable one Tilda test form only. Never print the secret URL. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {ROOT} from '../../modules/domain/config.mjs';

assert.ok(['--dry-run','--apply-approved'].includes(process.argv[2]));
const apply=process.argv[2]==='--apply-approved';
const state=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/tilda-test-config-state.json'),'utf8'));
const actor=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/epilaniya-tilda-form-test-state.json'),'utf8'));
assert.equal(state.testMode,true);
assert.equal(actor.stage,'complete');
assert.equal(state.actorIds.form,actor.userID);
assert.ok(/^\d+$/.test(state.sourceIds.form));
const formId='form4203031601';
const target=path.join(ROOT,'.runtime/tilda-forms.json');
if(!apply){
  console.log(JSON.stringify({dryRun:true,formId,networkId:state.networkId,branchId:state.branchIds[0],sourceId:state.sourceIds.form,configured:fs.existsSync(target)}));
  process.exit(0);
}
const token=randomBytes(32).toString('base64url');
const config={enabled:true,token,networkId:state.networkId,machineActorId:actor.userID,forms:{[formId]:{sourceId:state.sourceIds.form,branchId:state.branchIds[0],fields:{name:'Name',phone:'Phone',email:'Email',comment:'Comments'}}}};
if(fs.existsSync(target)){
  const existing=JSON.parse(fs.readFileSync(target,'utf8'));
  assert.deepEqual({...existing,token},config,'Refusing to alter an existing Tilda webhook');
  assert.equal(fs.statSync(target).mode&0o777,0o600);
  console.log(JSON.stringify({configured:true,formId,secretSha256:createHash('sha256').update(existing.token).digest('hex')}));
}else{
  const temp=target+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
  fs.renameSync(temp,target);
  fs.chmodSync(target,0o600);
  console.log(JSON.stringify({configured:true,formId,secretSha256:createHash('sha256').update(token).digest('hex')}));
}
