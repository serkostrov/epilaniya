import {createHash} from 'node:crypto';
import {stable} from '../math.mjs';

export const MAC_BACKUP_PROFILES = Object.freeze([
 'yclients-payroll-employee-aliases-v1',
 'yclients-payroll-settings-v1',
 'yclients-payroll-facts-v1',
]);
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[1-9][0-9]*$/;
const ALLOWED = new Set(['networkId','mode','profile','mappingVersion','sourceSystem','packet','sourceFileIds','checksums','backupReference','confirm','previewHash']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = () => { throw new Error('MAC_BACKUP_BINDING_INVALID'); };

// This projection is shared by the operator bridge and the domain verifier.
export function payrollBackupBinding(request, attachmentHashes) {
 if (!object(request) || Object.keys(request).some(key => !ALLOWED.has(key))) fail();
 const profile = request.profile ?? request.mappingVersion;
 if (!MAC_BACKUP_PROFILES.includes(profile) || request.mappingVersion !== profile ||
     (request.profile !== undefined && request.profile !== profile) ||
     request.sourceSystem !== 'yclients' || !ID.test(request.networkId ?? '') || !object(request.packet)) fail();
 if (request.mode === 'preview') {
  if (request.confirm !== undefined || request.previewHash !== undefined) fail();
 } else if (request.mode === 'apply') {
  if (request.confirm !== true || !HASH.test(request.previewHash ?? '')) fail();
 } else fail();
 if (!Array.isArray(attachmentHashes) || !attachmentHashes.length ||
     attachmentHashes.some(value => typeof value !== 'string' || !HASH.test(value))) fail();
 if (request.sourceFileIds !== undefined || request.checksums !== undefined) {
  if (!Array.isArray(request.sourceFileIds) || !request.sourceFileIds.length || !object(request.checksums) ||
      request.sourceFileIds.some(id => typeof id !== 'string' || !ID.test(id)) ||
      new Set(request.sourceFileIds).size !== request.sourceFileIds.length ||
      Object.keys(request.checksums).length !== request.sourceFileIds.length ||
      request.sourceFileIds.some(id => !HASH.test(request.checksums[id] ?? ''))) fail();
  const supplied = request.sourceFileIds.map(id => request.checksums[id]).sort();
  const verified = [...attachmentHashes].sort();
  if (JSON.stringify(supplied) !== JSON.stringify(verified)) fail();
 }
 return {format:'epilaniya.payroll-backup-binding.v1',networkId:request.networkId,profile,
  sourceSystem:request.sourceSystem,packet:request.packet,attachmentHashes:[...attachmentHashes].sort()};
}
export function payrollBackupBindingHash(request, attachmentHashes) {
 return createHash('sha256').update(JSON.stringify(stable(payrollBackupBinding(request, attachmentHashes)))).digest('hex');
}
