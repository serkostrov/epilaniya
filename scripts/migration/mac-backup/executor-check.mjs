#!/usr/bin/env node
import {createHash,createPublicKey,verify} from 'node:crypto';
import {stable} from '../../../modules/domain/math.mjs';
import {readProtectedRegistryFile} from '../../../modules/domain/payroll/payroll-mac-receipt.mjs';
const root='/var/lib/epilaniya-mac-backup',configRoot='/etc/epilaniya/mac-backup';
const read=p=>JSON.parse(readProtectedRegistryFile(p).toString('utf8'));
const canonical=x=>Buffer.from(JSON.stringify(stable(x)));
const hash=x=>createHash('sha256').update(canonical(x)).digest('hex');
const fail=()=>{throw new Error('MAC_BACKUP_NOT_READY');};
let input='';for await(const chunk of process.stdin){input+=chunk;if(Buffer.byteLength(input)>4096)fail();}
const {reference,fresh,requireLease}=JSON.parse(input);
if(typeof reference!=='string'||!/^mac-receipt:[a-f0-9]{32}$/.test(reference)||typeof fresh!=='boolean'||typeof requireLease!=='boolean')fail();
const receiptId=reference.slice(12),config=read(`${configRoot}/config.json`),key=createPublicKey(readProtectedRegistryFile(`${configRoot}/mac-public.pem`));
const receipt=read(`${root}/receipts/${receiptId}.json`),payload=receipt.payload;
if(config.format!=='epilaniya.mac-backup-config.v1'||key.asymmetricKeyType!=='ed25519'||payload?.receiptId!==receiptId||!/^[a-f0-9]{32}$/.test(payload.captureId??'')||!verify(null,canonical(payload),key,Buffer.from(receipt.signature??'','base64')))fail();
const capture=read(`${root}/captures/${payload.captureId}.json`),now=Date.now();
if(capture.captureId!==payload.captureId||capture.installationId!==config.installationId||capture.databaseId!==config.databaseId||payload.captureHash!==hash(capture)||hash(payload.files)!==hash(capture.files))fail();
const start=Date.parse(capture.startedAt),end=Date.parse(capture.endedAt);
if(!Number.isFinite(start)||!Number.isFinite(end)||start>end||end>now||fresh&&now-start>1800000)fail();
if(requireLease){
 const challenge=read(`${root}/challenges/${receiptId}.json`),state=read(`${root}/leases/${receiptId}.json`),lease=state.lease,l=lease?.payload;
 if(!lease||!verify(null,canonical(l),key,Buffer.from(lease.signature??'','base64'))||state.nonce!==challenge.nonce||l.nonce!==challenge.nonce||l.receiptId!==receiptId||l.captureHash!==payload.captureHash||l.storageId!==payload.storageId||l.filesHash!==hash(capture.files)||Date.parse(challenge.expiresAt)<now||!Number.isFinite(Date.parse(l.checkedAt))||!Number.isFinite(Date.parse(l.expiresAt))||Date.parse(l.checkedAt)>now||Date.parse(l.expiresAt)<now||Date.parse(l.expiresAt)-Date.parse(l.checkedAt)>30000)fail();
}
process.stdout.write(JSON.stringify({reference,files:capture.files})+'\n');
