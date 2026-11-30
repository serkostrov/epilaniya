/** Recurring, read-only CRM -> Wazzup metadata sync. No business commands or messages. */
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {source,createProvider,fingerprint} from './sync-wazzup-crm.mjs';
import {buildWazzupCrmProjection} from '../../modules/integrations/wazzup-crm-projection.mjs';
import {buildWazzupLinkEvidence} from '../../modules/integrations/wazzup-link-evidence.mjs';
import {runMetadataSync} from '../../modules/integrations/wazzup-metadata-sync.mjs';

const requireSafe=(condition,code)=>{if(!condition)throw Object.assign(new Error(code),{safeCode:code});};
export function privateJson(file,value){
 const directory=path.dirname(file);requireSafe(path.isAbsolute(file),'ABSOLUTE_PRIVATE_PATH_REQUIRED');
 const parent=fs.lstatSync(directory);requireSafe(parent.isDirectory()&&!parent.isSymbolicLink()&&!(parent.mode&0o077),'PRIVATE_DIRECTORY_REQUIRED');
 if(fs.existsSync(file)){const stat=fs.lstatSync(file);requireSafe(stat.isFile()&&!stat.isSymbolicLink()&&!(stat.mode&0o077),'PRIVATE_FILE_REQUIRED');}
 const temporary=file+'.writing-'+randomUUID();
 const fd=fs.openSync(temporary,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temporary,file);const dfd=fs.openSync(directory,'r');try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
}
export function privateRead(file,maxBytes=16*1024*1024){
 const stat=fs.lstatSync(file);requireSafe(stat.isFile()&&!stat.isSymbolicLink()&&!(stat.mode&0o077)&&stat.size<maxBytes,'PRIVATE_CONFIG_REQUIRED');
 return JSON.parse(fs.readFileSync(file,'utf8'));
}
export function readConfig(file){
 const config=privateRead(file,32768);
 requireSafe(config.format==='epilaniya.wazzup-link-sync.v1'&&path.isAbsolute(config.root??'')&&path.isAbsolute(config.stateDirectory??'')&&typeof config.enabled==='boolean','INVALID_SYNC_CONFIG');
 requireSafe(['network','connection','responsibleUser'].every(k=>typeof config[k]==='string'&&/^\d+$/.test(config[k])),'INVALID_SYNC_TARGET');
 requireSafe(Array.isArray(config.excludedClientIds)&&config.excludedClientIds.every(id=>typeof id==='string'&&/^\d+$/.test(id)),'INVALID_SYNC_HOLDS');
 return config;
}
export function extractLinkEvidence(events,connectionId){
 return events.filter(r=>r.connection_id===connectionId&&r.direction==='in'&&r.result_json?.queue?.authenticated===true&&['message.received','message.echo'].includes(r.event_kind)&&r.payload_json?.kind===r.event_kind&&r.payload_json?.payload?.channel_code==='telegram').map(r=>{
  const p=r.payload_json.payload;return {connectionId:r.connection_id,externalThreadId:p.external_thread_id,senderKind:p.sender_kind,sender:p.sender,...(p.sender_name?{senderName:p.sender_name}:{})};
 });
}
export async function linkEvidence(config){
 const {Database,identifier,decode}=await import(pathToFileURL(path.join(config.root,'modules/domain/store.mjs')));
 const db=new Database();
 try{return await db.transaction(async tx=>{
  await tx.query('SET TRANSACTION READ ONLY');await tx.query("SET LOCAL statement_timeout='15000ms'");
  const m=tx.module('integration_events');const rows=await tx.query(`SELECT * FROM ${identifier(m.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND "values"->'connection_id'->>0=$4 AND "values"->'direction'->>0='in' AND "values"->'event_kind'->>0 IN ('message.received','message.echo') ORDER BY id LIMIT 20001`,[m.moduleID,tx.registry.namespaceID,config.network,config.connection]);
  requireSafe(rows.rows.length<=20000,'LINK_EVIDENCE_BOUND_EXCEEDED');
  return extractLinkEvidence(rows.rows.map(r=>decode('integration_events',r)),config.connection);
 },{networkId:config.network,isolation:'repeatable read'});}finally{await db.close();}
}
export async function currentProjection(config,provider){
 const options={root:config.root,network:config.network,connection:config.connection,scope:'network','responsible-user':config.responsibleUser};
 const input=await source(options,provider);input.linkEvidence=await linkEvidence(config);input.includeAllClients=true;input.excludedClientIds=config.excludedClientIds;
 const projection=buildWazzupCrmProjection(input);
 requireSafe(projection.contacts.length>0,'EMPTY_PROJECTION_REQUIRES_REVIEW');
 const evidence=buildWazzupLinkEvidence(input);
 return {...projection,review:[...evidence.heldClients].map(([clientId,reasons])=>({clientId,reasons:[...reasons].sort()}))};
}
export function sameBatchSource(kind,rows,planned,fresh){
 const byId=new Map(fresh[kind].map(row=>[row.id,fingerprint(row)]));
 if(!rows.every(row=>byId.get(row.id)===fingerprint(row)))return false;
 if(kind==='deals'){
  const priorContacts=new Map(planned.contacts.map(row=>[row.id,fingerprint(row)]));
  const currentContacts=new Map(fresh.contacts.map(row=>[row.id,fingerprint(row)]));
  if(!rows.every(row=>row.contacts.every(id=>priorContacts.has(id)&&currentContacts.get(id)===priorContacts.get(id))))return false;
 }
 return true;
}
export async function main(args){
 requireSafe(!(args.includes('--apply')&&args.includes('--preview')),'INVALID_ARGUMENTS');
 requireSafe(args[0]==='--config'&&path.isAbsolute(args[1]??'')&&args.slice(2).every(x=>['--apply','--preview'].includes(x))&&new Set(args).size===args.length,'INVALID_ARGUMENTS');
 const config=readConfig(args[1]),apply=args.includes('--apply');requireSafe(!apply||config.enabled,'SYNC_DISABLED');
 await import(pathToFileURL(path.join(config.root,'modules/domain/config.mjs')));
 const iframeFile=path.join(config.root,'.runtime/wazzup-iframe.env');
 if(fs.existsSync(iframeFile))process.loadEnvFile(iframeFile);
 requireSafe(process.env.EPILANIYA_WAZZUP_API_TOKEN&&process.env.EPILANIYA_WAZZUP_API_TOKEN===process.env.EPILANIYA_WAZZUP_IFRAME_TOKEN,'WAZZUP_ACCOUNT_KEY_MISMATCH');
 const provider=createProvider(process.env.EPILANIYA_WAZZUP_API_TOKEN);
 const projection=await currentProjection(config,provider);
 const journalFile=path.join(config.stateDirectory,'journal.json');
 const journal=fs.existsSync(journalFile)?privateRead(journalFile):{format:'epilaniya.wazzup-metadata-sync.v1',entries:{}};
 const summary=await runMetadataSync({projection,provider,journal,saveJournal:j=>privateJson(journalFile,j),dryRun:!apply,
  beforeBatch:async(kind,rows)=>{
   // Re-read native authorisation, current contacts/threads and conflicting
   // evidence immediately before every metadata batch. Changed entities wait
   // for the next pass; an unknown earlier effect keeps its original payload.
   const latest=readConfig(args[1]);
   if(!latest.enabled||fingerprint(latest)!==fingerprint(config))return false;
   const fresh=await currentProjection(latest,provider);
   return sameBatchSource(kind,rows,projection,fresh);
  }});
 const report={at:new Date().toISOString(),target:config.network,apply,crmWrites:0,messagesSent:0,projection:projection.summary,review:projection.review,sync:summary};
 privateJson(path.join(config.stateDirectory,apply?'last-run.json':'preview.json'),report);
 console.log(JSON.stringify({...report,reviewCount:report.review.length,review:undefined,sync:{...summary,heldReasons:undefined}}));
 requireSafe(!apply||(!summary.stopped&&summary.unknown===0),'WAZZUP_METADATA_REVIEW_REQUIRED');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 main(process.argv.slice(2)).catch(e=>{console.error(JSON.stringify({ok:false,code:e.safeCode??'WAZZUP_LINK_SYNC_FAILED'}));process.exitCode=1;});
}
