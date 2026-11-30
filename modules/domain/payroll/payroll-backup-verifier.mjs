import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT} from '../config.mjs';
import {verifyMigrationBackup} from '../imports/migration-backup.mjs';
import {readProtectedRegistryFile,validatePayrollMacReceipt} from './payroll-mac-receipt.mjs';
import {requireThat} from '../errors.mjs';

const configRoot='/etc/epilaniya/mac-backup';
const registry='/var/lib/epilaniya-mac-backup';
function installationHash() {
 const source=path.join(ROOT,'config/generated/registry.json');
 const stat=fs.lstatSync(source);
 if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(source)!==source) throw new Error();
 return createHash('sha256').update(fs.readFileSync(source)).digest('hex');
}

export function createPayrollBackupVerifier({readProtected=readProtectedRegistryFile,readInstallationHash=installationHash,verifyLegacy=verifyMigrationBackup,now=Date.now}={}) {
 const readJson=path=>JSON.parse(readProtected(path).toString('utf8'));
 return async function verifyPayrollBackup(reference,{tx,actorId,networkId,operationKey,request,attachmentHashes}={}) {
 if (typeof reference!=='string' || !reference.startsWith('mac-receipt:')) return verifyLegacy(reference);
 try {
  const receiptId=reference.slice('mac-receipt:'.length);
  if (!/^[a-f0-9]{32}$/.test(receiptId) || typeof operationKey!=='string') throw new Error();
  const config=readJson(`${configRoot}/config.json`);
  if (config.format!=='epilaniya.mac-backup-config.v1' || !tx) throw new Error();
  if (readInstallationHash()!==config.installationId) throw new Error();
  let identity;
  try { identity=(await tx.query("SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS identity FROM pg_control_system()")).rows[0]?.identity; }
  catch { requireThat(false,'MAC_BACKUP_SOURCE_IDENTITY_UNAVAILABLE','Не удалось проверить базу источника резервной копии',503); }
  if (typeof identity!=='string' || createHash('sha256').update(identity).digest('hex')!==config.databaseId) throw new Error();
  const publicKey=readProtected(`${configRoot}/mac-public.pem`);
  const receipt=readJson(`${registry}/receipts/${receiptId}.json`);
  if (!/^[a-f0-9]{32}$/.test(receipt.payload?.captureId??'')) throw new Error();
  const capture=readJson(`${registry}/captures/${receipt.payload.captureId}.json`);
  const challenge=readJson(`${registry}/challenges/${receiptId}.json`);
  const leaseState=readJson(`${registry}/leases/${receiptId}.json`);
  if (!/^[a-f0-9]{32}$/.test(challenge.nonce??'') || challenge.nonce!==leaseState.nonce || !Number.isFinite(Date.parse(challenge.expiresAt)) || Date.parse(challenge.expiresAt)<now()) throw new Error();
  validatePayrollMacReceipt({capture,receipt,lease:leaseState.lease,publicKey,actorId,networkId,operationKey,receiptId,leaseNonce:leaseState.nonce,
   expectedInstallationId:config.installationId,expectedDatabaseId:config.databaseId,request,attachmentHashes,now:now()});
 } catch (error) {
  if (error.code==='MAC_BACKUP_SOURCE_IDENTITY_UNAVAILABLE') throw error;
  requireThat(false,'MIGRATION_BACKUP_INVALID','Резервная копия недоступна или не подтверждена',422);
 }
}

}

export const verifyPayrollBackup=createPayrollBackupVerifier();
