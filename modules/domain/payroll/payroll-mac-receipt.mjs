import fs from 'node:fs';
import {createHash, createPublicKey, verify} from 'node:crypto';
import {stable} from '../math.mjs';
import {MAC_BACKUP_PROFILES, payrollBackupBindingHash} from './payroll-backup-binding.mjs';

const HEX = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;
const canonical = value => Buffer.from(JSON.stringify(stable(value)));
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const invalid = () => { throw new Error('MAC_BACKUP_RECEIPT_INVALID'); };
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
 Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const time = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
 Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? Date.parse(value) : NaN;
const signed = (key, payload, signature) => {
 try { return typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
  verify(null, canonical(payload), key, Buffer.from(signature, 'base64')); } catch { return false; }
};

export function validatePayrollMacReceipt({capture, receipt, lease, publicKey, actorId, networkId, operationKey, receiptId, leaseNonce, expectedInstallationId, expectedDatabaseId, request, attachmentHashes, now = Date.now()}) {
 if (!exact(capture,['format','captureId','nonce','installationId','databaseId','startedAt','endedAt','sourcesAtomic','files']) ||
  capture.format !== 'epilaniya.mac-capture.v1' || !ID.test(capture.captureId) || !ID.test(capture.nonce) ||
  !HEX.test(expectedInstallationId ?? '') || !HEX.test(expectedDatabaseId ?? '') ||
  capture.installationId !== expectedInstallationId || capture.databaseId !== expectedDatabaseId || capture.sourcesAtomic !== false ||
  !exact(capture.files,['database.dump','runtime-private.tar.gz'])) invalid();
 for (const file of Object.values(capture.files))
  if (!exact(file,['sha256','size']) || !HEX.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size <= 0) invalid();
 const start=time(capture.startedAt), end=time(capture.endedAt);
 if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end) || start > end || end > now || now-start > 1800000) invalid();
 if (!exact(receipt,['payload','signature']) || !exact(receipt.payload,['format','receiptId','captureId','captureHash','actorId','networkId','operationKey','profile','bindingHash','storageId','files','restore']) ||
  receipt.payload.format !== 'epilaniya.mac-receipt.v1' || !ID.test(receiptId ?? '') || receipt.payload.receiptId !== receiptId || request.backupReference !== `mac-receipt:${receiptId}` || receipt.payload.captureId !== capture.captureId ||
  receipt.payload.captureHash !== hash(capture) || receipt.payload.actorId !== actorId || receipt.payload.networkId !== networkId ||
  receipt.payload.operationKey !== operationKey || !MAC_BACKUP_PROFILES.includes(receipt.payload.profile) ||
  receipt.payload.profile !== (request.profile ?? request.mappingVersion) || request.networkId !== networkId ||
  receipt.payload.bindingHash !== payrollBackupBindingHash(request,attachmentHashes) ||
  !ID.test(receipt.payload.storageId ?? '') || hash(receipt.payload.files) !== hash(capture.files) ||
  !exact(receipt.payload.restore,['format','status','finishedAt']) ||
  receipt.payload.restore.format !== 'epilaniya.local-pg-restore-and-runtime.v1' || receipt.payload.restore.status !== 'passed' ||
  !Number.isFinite(time(receipt.payload.restore.finishedAt)) || time(receipt.payload.restore.finishedAt) < end || time(receipt.payload.restore.finishedAt) > now) invalid();
 let key; try { key=publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey); } catch { invalid(); }
 if (key.asymmetricKeyType !== 'ed25519' || !signed(key,receipt.payload,receipt.signature)) invalid();
 if (!exact(lease,['payload','signature']) || !exact(lease.payload,['format','receiptId','captureHash','storageId','filesHash','nonce','checkedAt','expiresAt']) ||
  lease.payload.format !== 'epilaniya.mac-lease.v1' || lease.payload.receiptId !== receipt.payload.receiptId ||
  lease.payload.captureHash !== hash(capture) || lease.payload.storageId !== receipt.payload.storageId ||
  lease.payload.filesHash !== hash(capture.files) || !ID.test(leaseNonce ?? '') || lease.payload.nonce !== leaseNonce) invalid();
 const checked=time(lease.payload.checkedAt), expires=time(lease.payload.expiresAt);
 if (!Number.isFinite(checked) || !Number.isFinite(expires) || checked > now || expires < now || expires <= checked || expires-checked > 30000 || !signed(key,lease.payload,lease.signature)) invalid();
 return true;
}

// Only root-owned, non-writable registry components may influence the API process.
export function readProtectedRegistryFile(path, {owner = 0, io = fs} = {}) {
 if (typeof path !== 'string' || !path.startsWith('/') || path.split('/').some(part => part === '..' || part === '.')) invalid();
 const parts=path.split('/').filter(Boolean); let parent='';
 for (const part of parts.slice(0,-1)) {
  parent += '/'+part;
  const stat=io.lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner || (stat.mode & 0o022)) invalid();
 }
 const fd=io.openSync(path,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
 try {
  const stat=io.fstatSync(fd);
  if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o022) || stat.nlink !== 1 || stat.size > 1024*1024) invalid();
  return io.readFileSync(fd);
 } finally { io.closeSync(fd); }
}
