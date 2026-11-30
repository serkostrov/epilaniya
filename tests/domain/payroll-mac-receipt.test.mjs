import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign, createHash} from 'node:crypto';
import {stable} from '../../modules/domain/math.mjs';
import {payrollBackupBindingHash} from '../../modules/domain/payroll/payroll-backup-binding.mjs';
import {validatePayrollMacReceipt as validate} from '../../modules/domain/payroll/payroll-mac-receipt.mjs';
const canonical=value=>Buffer.from(JSON.stringify(stable(value)));
const digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const signPayload=payload=>({payload,signature:sign(null,canonical(payload),privateKey).toString('base64')});
function sample(){
 const now=Date.parse('2026-11-02T12:01:00.000Z'), id='a'.repeat(32), nonce='b'.repeat(32), h='c'.repeat(64);
 const capture={format:'epilaniya.mac-capture.v1',captureId:id,nonce,installationId:h,databaseId:h,startedAt:'2026-11-02T12:00:00.000Z',endedAt:'2026-11-02T12:00:10.000Z',sourcesAtomic:false,files:{'database.dump':{sha256:h,size:1},'runtime-private.tar.gz':{sha256:h,size:2}}};
 const request={networkId:'1',mode:'apply',profile:'yclients-payroll-facts-v1',mappingVersion:'yclients-payroll-facts-v1',sourceSystem:'yclients',packet:{a:1},sourceFileIds:['2'],checksums:{2:h},confirm:true,previewHash:h,backupReference:'mac-receipt:'+id};
 const receipt=signPayload({format:'epilaniya.mac-receipt.v1',receiptId:id,captureId:id,captureHash:digest(capture),actorId:'3',networkId:'1',operationKey:'operation:apply',profile:request.profile,bindingHash:payrollBackupBindingHash(request,[h]),storageId:nonce,files:capture.files,restore:{format:'epilaniya.local-pg-restore-and-runtime.v1',status:'passed',finishedAt:'2026-11-02T12:00:30.000Z'}});
 const lease=signPayload({format:'epilaniya.mac-lease.v1',receiptId:id,captureHash:digest(capture),storageId:nonce,filesHash:digest(capture.files),nonce,checkedAt:'2026-11-02T12:00:50.000Z',expiresAt:'2026-11-02T12:01:10.000Z'});
 return {capture,receipt,lease,publicKey,actorId:'3',networkId:'1',operationKey:'operation:apply',receiptId:id,leaseNonce:nonce,expectedInstallationId:h,expectedDatabaseId:h,request,attachmentHashes:[h],now};
}
test('signed capture, context and live lease are required',()=>{
 const s=sample();assert.equal(validate(s),true);
 for(const changed of [
  {...s,expectedInstallationId:'d'.repeat(64)}, {...s,expectedDatabaseId:'d'.repeat(64)}, {...s,actorId:'4'}, {...s,operationKey:'wrong'}, {...s,networkId:'2'}, {...s,leaseNonce:'f'.repeat(32)},
  {...s,now:s.now+11000}, {...s,now:s.now+1800001}, {...s,now:s.now-59000},
  {...s,publicKey:generateKeyPairSync('ed25519').publicKey},
  {...s,capture:{...s.capture,files:{...s.capture.files,'database.dump':{sha256:'d'.repeat(64),size:1}}}},
  {...s,request:{...s.request,packet:{a:2}}},
 ]) assert.throws(()=>validate(changed));
});

test('protected registry verifier binds verified file hashes and trusted engine context',async()=>{
 const {createPayrollBackupVerifier}=await import('../../modules/domain/payroll/payroll-backup-verifier.mjs');
 const s=sample(), identity='synthetic-system:42';
 s.capture.databaseId=createHash('sha256').update(identity).digest('hex');
 s.expectedDatabaseId=s.capture.databaseId;
 s.receipt.payload.captureHash=digest(s.capture);
 s.receipt=signPayload(s.receipt.payload);
 s.lease.payload.captureHash=digest(s.capture);
 s.lease=signPayload(s.lease.payload);
 const root='/var/lib/epilaniya-mac-backup', configRoot='/etc/epilaniya/mac-backup';
 const files=new Map([
  [`${configRoot}/config.json`,{format:'epilaniya.mac-backup-config.v1',installationId:s.expectedInstallationId,databaseId:s.expectedDatabaseId}],
  [`${configRoot}/mac-public.pem`,s.publicKey.export({type:'spki',format:'pem'})],
  [`${root}/captures/${s.capture.captureId}.json`,s.capture],
  [`${root}/receipts/${s.receiptId}.json`,s.receipt],
  [`${root}/challenges/${s.receiptId}.json`,{nonce:s.leaseNonce,expiresAt:'2026-11-02T12:01:20.000Z'}],
  [`${root}/leases/${s.receiptId}.json`,{nonce:s.leaseNonce,lease:s.lease}],
 ]);
 let legacy=0;
 const verifier=createPayrollBackupVerifier({readProtected:path=>{const value=files.get(path);if(!value)throw Error('missing');return Buffer.from(typeof value==='string'?value:JSON.stringify(value));},readInstallationHash:()=>s.expectedInstallationId,verifyLegacy:()=>{legacy++;},now:()=>s.now});
 const context={tx:{query:async()=>({rows:[{identity}]})},actorId:s.actorId,networkId:s.networkId,operationKey:s.operationKey,request:s.request,attachmentHashes:s.attachmentHashes};
 await verifier(s.request.backupReference,context);
 await assert.rejects(verifier(s.request.backupReference,{...context,operationKey:'other-key'}),{code:'MIGRATION_BACKUP_INVALID'});
 await assert.rejects(verifier(s.request.backupReference,{...context,attachmentHashes:['d'.repeat(64)]}),{code:'MIGRATION_BACKUP_INVALID'});
 await assert.rejects(verifier(s.request.backupReference,{...context,tx:{query:async()=>{throw Error('denied');}}}),{code:'MAC_BACKUP_SOURCE_IDENTITY_UNAVAILABLE'});
 await verifier('/legacy/reference',context);assert.equal(legacy,1);
});

test('registry filesystem policy rejects writable parents, symlinks and non-root files',async()=>{
 const {readProtectedRegistryFile}=await import('../../modules/domain/payroll/payroll-mac-receipt.mjs');
 let directory={uid:0,mode:0o755,isDirectory:()=>true,isSymbolicLink:()=>false};
 let file={uid:0,mode:0o640,nlink:1,size:2,isFile:()=>true};
 let closed=0,flags=0;
 const io={lstatSync:()=>directory,openSync:(path,mode)=>{flags=mode;return 42;},fstatSync:()=>file,readFileSync:()=>Buffer.from('{}'),closeSync:()=>{closed++;}};
 assert.equal(readProtectedRegistryFile('/protected/registry/file',{io}).toString(),'{}');
 assert.ok(flags & (await import('node:fs')).constants.O_NOFOLLOW);assert.equal(closed,1);
 directory={...directory,mode:0o777};assert.throws(()=>readProtectedRegistryFile('/protected/registry/file',{io}));
 directory={...directory,mode:0o755,isSymbolicLink:()=>true};assert.throws(()=>readProtectedRegistryFile('/protected/registry/file',{io}));
 directory={...directory,isSymbolicLink:()=>false};file={...file,uid:501};assert.throws(()=>readProtectedRegistryFile('/protected/registry/file',{io}));
 file={...file,uid:0,nlink:2};assert.throws(()=>readProtectedRegistryFile('/protected/registry/file',{io}));
});
