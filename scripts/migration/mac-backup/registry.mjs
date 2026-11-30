#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {createHash,createPublicKey,randomBytes,verify} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {stable} from '../../../modules/domain/math.mjs';
import {readProtectedRegistryFile} from '../../../modules/domain/payroll/payroll-mac-receipt.mjs';
import {MAC_BACKUP_PROFILES} from '../../../modules/domain/payroll/payroll-backup-binding.mjs';
const root='/var/lib/epilaniya-mac-backup', configRoot='/etc/epilaniya/mac-backup';
const id=x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
const canonical=x=>Buffer.from(JSON.stringify(stable(x)));
const hash=x=>createHash('sha256').update(canonical(x)).digest('hex');
const fail=()=>{throw new Error('REGISTRY_REQUEST_INVALID');};
const read=x=>JSON.parse(readProtectedRegistryFile(x).toString('utf8'));
const signed=(key,obj)=>{try{return obj && typeof obj.signature==='string' && verify(null,canonical(obj.payload),key,Buffer.from(obj.signature,'base64'));}catch{return false;}};
function put(directory,name,value,immutable=false) {
 // Validate the protected directory itself using the fixed, root-owned marker.
 readProtectedRegistryFile(`${directory}/.registry`);
 const temp=path.join(directory,`.${randomBytes(16).toString('hex')}.tmp`),target=path.join(directory,name+'.json');
 const fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o640);
 try {fs.fchmodSync(fd,0o640);fs.writeFileSync(fd,canonical(value));fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
 try {if(immutable)fs.linkSync(temp,target);else fs.renameSync(temp,target);} finally {try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
 const dir=fs.openSync(directory,fs.constants.O_RDONLY);try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
}
export function registryCommand(input) {
 if (!input || !['register','challenge','lease'].includes(input.action)) fail();
 const config=read(`${configRoot}/config.json`), key=createPublicKey(readProtectedRegistryFile(`${configRoot}/mac-public.pem`));
 if(config.format!=='epilaniya.mac-backup-config.v1'||key.asymmetricKeyType!=='ed25519')fail();
 if(input.action==='register') {
  const r=input.receipt,p=r?.payload;
  if (!signed(key,r)||p?.format!=='epilaniya.mac-receipt.v1'||!id(p.receiptId)||!id(p.captureId)||!MAC_BACKUP_PROFILES.includes(p.profile)) fail();
  const c=read(`${root}/captures/${p.captureId}.json`);
  if(c.installationId!==config.installationId||c.databaseId!==config.databaseId||p.captureHash!==hash(c)||hash(p.files)!==hash(c.files))fail();
  try { put(`${root}/receipts`,p.receiptId,r,true); }
  catch(error) {
   if(error.code!=='EEXIST' || hash(read(`${root}/receipts/${p.receiptId}.json`))!==hash(r)) throw error;
  }
  return{receiptId:p.receiptId};
 }
 if(!id(input.receiptId))fail();
 const receipt=read(`${root}/receipts/${input.receiptId}.json`);
 if(!signed(key,receipt)||receipt.payload.receiptId!==input.receiptId)fail();
 if(input.action==='challenge') {
  const challenge={nonce:randomBytes(16).toString('hex'),expiresAt:new Date(Date.now()+1200000).toISOString()};
  put(`${root}/challenges`,input.receiptId,challenge);return challenge;
 }
 const challenge=read(`${root}/challenges/${input.receiptId}.json`),lease=input.lease,p=lease?.payload;
 if (!signed(key,lease)||!id(challenge.nonce)||Date.parse(challenge.expiresAt)<Date.now()||p?.format!=='epilaniya.mac-lease.v1'||p.receiptId!==input.receiptId||p.nonce!==challenge.nonce||p.captureHash!==receipt.payload.captureHash||p.storageId!==receipt.payload.storageId||p.filesHash!==hash(receipt.payload.files)||!Number.isFinite(Date.parse(p.checkedAt))||!Number.isFinite(Date.parse(p.expiresAt))||Date.parse(p.checkedAt)>Date.now()||Date.parse(p.expiresAt)<Date.now()||Date.parse(p.expiresAt)-Date.parse(p.checkedAt)>30000||Date.parse(p.expiresAt)<=Date.parse(p.checkedAt))fail();
 put(`${root}/leases`,input.receiptId,{nonce:challenge.nonce,lease});return{receiptId:input.receiptId};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 if(process.geteuid()!==0)fail();
 let input='';for await(const chunk of process.stdin){input+=chunk;if(Buffer.byteLength(input)>1024*1024)fail();}
 process.stdout.write(JSON.stringify(registryCommand(JSON.parse(input)))+'\n');
}
