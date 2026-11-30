#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash,createPrivateKey,createPublicKey,randomBytes,sign,verify} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {stable} from '../../../modules/domain/math.mjs';
import {payrollBackupBindingHash} from '../../../modules/domain/payroll/payroll-backup-binding.mjs';
const canonical = value => Buffer.from(JSON.stringify(stable(value)));
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = () => { throw new Error('ATTESTATION_INVALID'); };
const signPayload=(key,payload)=>({payload,signature:sign(null,canonical(payload),key).toString('base64')});
const helper=path.join(path.dirname(fileURLToPath(import.meta.url)),'local-validation.py');

export function makeAttestation(input,{storageRoot,keyFile,now=()=>Date.now()}={}) {
 if (!input || !['receipt','lease'].includes(input.mode) || typeof input.captureDirectory !== 'string') fail();
 const root=fs.realpathSync(storageRoot), directory=fs.realpathSync(input.captureDirectory);
 if (path.dirname(directory)!==root || !path.basename(directory).startsWith('capture-') || fs.lstatSync(input.captureDirectory).isSymbolicLink()) fail();
 const keyFd=fs.openSync(keyFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 let key;
 try {
  const stat=fs.fstatSync(keyFd);
  if (!stat.isFile() || stat.uid!==process.getuid() || stat.mode&0o077 || stat.nlink!==1 || stat.size>4096) fail();
  key=createPrivateKey(fs.readFileSync(keyFd));
 } finally {fs.closeSync(keyFd);}
 if (key.asymmetricKeyType!=='ed25519') fail();
 const command=spawnSync('/usr/bin/python3',[helper,input.mode==='receipt'?'restore':'rehash',directory],{encoding:'utf8',timeout:1900000,maxBuffer:1024*1024,env:{HOME:process.env.HOME,USER:process.env.USER,LOGNAME:process.env.LOGNAME,PATH:'/usr/bin:/bin',PYTHONDONTWRITEBYTECODE:'1'}});
 if (command.error || command.status!==0) fail();
 const capture=JSON.parse(command.stdout);
 const start=Date.parse(capture.startedAt),end=Date.parse(capture.endedAt),instant=now();
 if (capture.format!=='epilaniya.mac-capture.v1' || !id(capture.captureId) || !id(capture.nonce) || !sha(capture.installationId) || !sha(capture.databaseId) || capture.sourcesAtomic!==false || !Number.isFinite(start) || !Number.isFinite(end) || start>end || end>instant || instant-start>1800000) fail();
 if (input.mode==='receipt') {
  if (typeof input.actorId!=='string' || !/^[1-9][0-9]*$/.test(input.actorId) || typeof input.operationKey!=='string' || input.operationKey.length<8 || input.operationKey.length>200) fail();
  const bindingHash=payrollBackupBindingHash(input.request,input.attachmentHashes);
  const payload={format:'epilaniya.mac-receipt.v1',receiptId:randomBytes(16).toString('hex'),captureId:capture.captureId,captureHash:hash(capture),actorId:input.actorId,networkId:input.request.networkId,operationKey:input.operationKey,profile:input.request.profile??input.request.mappingVersion,bindingHash,storageId:capture.captureId,files:capture.files,restore:{format:'epilaniya.local-pg-restore-and-runtime.v1',status:'passed',finishedAt:new Date(instant).toISOString()}};
  return signPayload(key,payload);
 }
 const receipt=input.receipt;
 if (!id(input.nonce) || !receipt || receipt.payload?.captureId!==capture.captureId || receipt.payload?.captureHash!==hash(capture) || receipt.payload?.storageId!==capture.captureId || hash(receipt.payload?.files)!==hash(capture.files) || !verify(null,canonical(receipt.payload),createPublicKey(key),Buffer.from(receipt.signature??'','base64'))) fail();
 return signPayload(key,{format:'epilaniya.mac-lease.v1',receiptId:receipt.payload.receiptId,captureHash:hash(capture),storageId:receipt.payload.storageId,filesHash:hash(capture.files),nonce:input.nonce,checkedAt:new Date(instant).toISOString(),expiresAt:new Date(instant+30000).toISOString()});
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
 let data='';for await (const chunk of process.stdin) {data+=chunk;if(Buffer.byteLength(data)>4*1024*1024)fail();}
 const home=process.env.HOME;
 if (!home) fail();
 const result=makeAttestation(JSON.parse(data),{storageRoot:path.join(home,'Folder/01_WORK/01_CLIENTS/Epilaniya/.runtime/mac-backup-receipts/backups'),keyFile:path.join(home,'.config/epilaniya/mac-backup-ed25519.pem')});
 process.stdout.write(JSON.stringify(result)+'\n');
}
