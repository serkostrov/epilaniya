/** Apply the pinned plan exclusively through the existing native WF-05 action. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {Database,digest} from '../../../modules/domain/store.mjs';

const [mode,planPath,backupPath]=process.argv.slice(2);
if(!['--inspect','--apply'].includes(mode)||!planPath)throw new Error('Use --inspect|--apply private-plan.json [backup-directory]');
const payload=fs.readFileSync(planPath),plan=JSON.parse(payload),planSha=createHash('sha256').update(payload).digest('hex');
if(plan.format!=='epilaniya.visit-end-updates.v1'||plan.networkId!=='515236727552475137')throw new Error('Unexpected plan context');
const folder=path.dirname(path.resolve(planPath)),statePath=path.join(folder,'apply-state.json');
const privateMode=p=>{if(fs.lstatSync(p).isSymbolicLink()||(fs.statSync(p).mode&0o077))throw new Error('Private path required');};
privateMode(folder);privateMode(planPath);
const save=value=>{
 const temp=statePath+'.tmp',fd=fs.openSync(temp,'w',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temp,statePath);const dir=fs.openSync(folder,'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
};
const config=JSON.parse(fs.readFileSync('.runtime/environment.json'));
const token=JSON.parse(fs.readFileSync('.runtime/admin-token.json')).access_token;
const base=`http://127.0.0.1:${config.domain_port}`;
const actorResponse=await fetch(base+'/v1/me',{headers:{Authorization:`Bearer ${token}`}});
if(!actorResponse.ok)throw new Error(`Migration session unavailable HTTP ${actorResponse.status}`);
const actor=await actorResponse.json(),actorId=String(actor.userId);
if(!/^[1-9][0-9]*$/.test(actorId))throw new Error('Migration actor unavailable');
const db=new Database();
let state=fs.existsSync(statePath)?JSON.parse(fs.readFileSync(statePath)):null;
if(state&&(state.planSha!==planSha||state.actorId!==actorId))throw new Error('Saved operation context changed');
const receipt=async command=>db.transaction(async tx=>{
 await tx.query('SET TRANSACTION READ ONLY');
 const result=await tx.query('SELECT actor_id::text,command,request_hash,status,response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2',[plan.networkId,command.operationKey]);
 if(result.rows.length>1)throw new Error('Duplicate receipt');
 const row=result.rows[0];
 if(row&&(row.actor_id!==actorId||row.command!=='WF-05'||row.request_hash!==digest({code:'WF-05',request:command.request})))throw new Error('Receipt context changed');
 return row;
},{networkId:plan.networkId});
const check=async(command,applied)=>db.transaction(async tx=>{
 await tx.query('SET TRANSACTION READ ONLY');
 const current=await tx.get('visits',command.request.visitId);
 if(current.source_key!==command.sourceKey)throw new Error('Visit identity changed');
 if(applied){
  for(const [input,field] of [['endsAt','ends_at'],['employeeId','employee_id']])if(Object.hasOwn(command.request.patch,input)&&current[field]!==command.request.patch[input])throw new Error('Applied field readback mismatch');
 }else{
  for(const [field,value] of Object.entries(command.expectedBefore))if((current[field]??null)!==(value??null))throw new Error(`Visit preflight changed: ${field}`);
 }
 return current;
},{networkId:plan.networkId});
try{
 const problems=[];
 for(const command of plan.commands){
  const prior=await receipt(command);
  try{await check(command,prior?.response?.ok===true);}catch(error){problems.push({visitId:command.request.visitId,reason:error.message});}
 }
 console.log(JSON.stringify({mode,planSha,planned:plan.summary,preflightChanged:problems.length}));
 if(problems.length){fs.writeFileSync(path.join(folder,'preflight-changed.json'),JSON.stringify(problems),{mode:0o600});throw new Error('Live records changed; prepare a fresh reviewed plan');}
 if(mode==='--inspect')process.exitCode=0;
 else{
  if(!state){
   if(!backupPath||!fs.existsSync(path.join(backupPath,'database.dump')))throw new Error('Verified backup required');
   privateMode(backupPath);privateMode(path.join(backupPath,'database.dump'));
   execFileSync('/usr/lib/postgresql/16/bin/pg_restore',['--list',path.join(backupPath,'database.dump')],{stdio:'ignore'});
   state={format:'epilaniya.visit-end-apply.v1',planSha,actorId,backupPath,backupSha:createHash('sha256').update(fs.readFileSync(path.join(backupPath,'database.dump'))).digest('hex'),operations:{}};
   save(state);
  }
  if(createHash('sha256').update(fs.readFileSync(path.join(state.backupPath,'database.dump'))).digest('hex')!==state.backupSha)throw new Error('Backup changed');
  let applied=0,rejected=0;
  for(const command of plan.commands){
   let prior=await receipt(command);
   if(!prior){
    state.operations[command.operationKey]={request:command.request,status:'sending'};save(state);
    const response=await fetch(base+'/v1/actions/WF-05',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({operationKey:command.operationKey,request:command.request}),signal:AbortSignal.timeout(130000)});
    const result=await response.json();
    state.operations[command.operationKey]={request:command.request,status:'received',httpStatus:response.status,result};save(state);
    prior=await receipt(command);
    if(!prior)throw new Error('Outcome uncertain; resume the identical saved operation');
   }
   if(prior.response?.ok){await check(command,true);applied++;}
   else{rejected++;state.operations[command.operationKey]={request:command.request,status:'rejected',result:prior.response};save(state);}
   if((applied+rejected)%25===0)console.log(JSON.stringify({processed:applied+rejected,applied,rejected}));
  }
  state.summary={applied,rejected,finishedAt:new Date().toISOString()};save(state);
  console.log(JSON.stringify(state.summary));
 }
}finally{await db.close();}
