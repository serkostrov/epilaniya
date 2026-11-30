import {certificateSourceProfile,certificateSourceProofs} from './certificate-source-profiles.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {constants} from 'node:fs';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {exactKeys,hash,hashValid,recordId,instantMs,immutable} from './certificate-rules.mjs';
import {requireRole,authorizeCommand} from '../access/auth.mjs';

export const CERTIFICATE_SOURCE_MODE='certificate_source_opening';
export const isCertificateSourceOpening=r=>r?.mode===CERTIFICATE_SOURCE_MODE;
const fail=ok=>requireThat(ok,'CERTIFICATE_SOURCE_PACKET_UNAVAILABLE','Пакет источника недоступен или требует повторной проверки',409);
export function validateCertificateSourceWire(r){
 try{exactKeys(r,['mode','networkId','batchId','batchDigest']);fail(r.mode===CERTIFICATE_SOURCE_MODE&&recordId(r.networkId)&&typeof r.batchId==='string'&&/^[A-Za-z0-9_-]{43}$/.test(r.batchId)&&Buffer.from(r.batchId,'base64url').length===32&&Buffer.from(r.batchId,'base64url').toString('base64url')===r.batchId&&hashValid(r.batchDigest));}catch{fail(false);}
 return r;
}
function directory(file,uid){const s=fs.lstatSync(file);fail(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===uid&&(s.mode&0o777)===0o700);return s;}
function bytes(file,max,uid){
 const initial=fs.lstatSync(file);fail(initial.isFile()&&!initial.isSymbolicLink()&&initial.nlink===1&&initial.uid===uid&&(initial.mode&0o777)===0o600&&initial.size>0&&initial.size<=max);
 const fd=fs.openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const s=fs.fstatSync(fd);fail(s.dev===initial.dev&&s.ino===initial.ino&&s.size===initial.size&&s.uid===uid&&s.nlink===1&&(s.mode&0o777)===0o600&&s.ctimeMs===initial.ctimeMs);const b=fs.readFileSync(fd);const after=fs.fstatSync(fd);fail(b.length===s.size&&after.size===s.size&&after.mtimeMs===s.mtimeMs&&after.ctimeMs===s.ctimeMs);return b;}finally{fs.closeSync(fd);}
}
const PROOFS=['registry','identity','conditions','instanceTypes','currentBalances','clientMappings','templateMappings'];
function approvalProfile(approval){
 exactKeys(approval,['batchDigest','manifestSHA256','proofs'],['sourceProfile']);
 const profile=certificateSourceProfile(approval.sourceProfile);
 fail(!Object.hasOwn(approval,'sourceProfile')||profile.fresh);
 exactKeys(approval.proofs,profile.proofKeys);
 if(profile.fresh)certificateSourceProofs(approval.sourceProfile,approval.proofs);
 return profile;
}
// Operator-only activation. The file path is fixed under ROOT; neither the
// request nor the file can select another directory or an unpinned packet.
export function loadCertificateSourceStagingConfig({root=ROOT,env=process.env}={}){
 const file=env.CERTIFICATE_SOURCE_APPROVALS_FILE,pin=env.CERTIFICATE_SOURCE_APPROVALS_SHA256;
 if(file===undefined&&pin===undefined)return undefined;
 try{
  fail(typeof file==='string'&&hashValid(pin));
  const absolute=path.resolve(root),runtime=path.join(absolute,'.runtime'),parent=path.join(runtime,'certificate-source-staging');
  fail(fs.realpathSync(absolute)===absolute&&!fs.lstatSync(absolute).isSymbolicLink()&&fs.realpathSync(runtime)===runtime&&!fs.lstatSync(runtime).isSymbolicLink());
  const uid=process.getuid(),before=directory(parent,uid);
  fail(file===path.join(parent,'approvals.json')&&fs.realpathSync(parent)===parent);
  const raw=bytes(file,512*1024,uid);fail(hash(raw)===pin);
  const approvals=JSON.parse(raw.toString('utf8')),ids=Object.keys(approvals);exactKeys(approvals,ids);fail(ids.length>0&&ids.length<=128);
  for(const id of ids){
   const approval=approvals[id];approvalProfile(approval);
   validateCertificateSourceWire({mode:CERTIFICATE_SOURCE_MODE,networkId:'1',batchId:id,batchDigest:approval.batchDigest});
   fail(hashValid(approval.manifestSHA256)&&Object.values(approval.proofs).every(hashValid));
  }
  const after=directory(parent,uid);fail(before.dev===after.dev&&before.ino===after.ino&&before.ctimeMs===after.ctimeMs&&fs.realpathSync(parent)===parent);
  return immutable({root:absolute,approvals});
 }catch{fail(false);}
}
// This trust configuration is injected by a server operator, never HTTP input.
// No default runtime activation and no arbitrary filenames/paths in the wire.
export function loadCertificateSourceBatch(r,actor,{root=ROOT,approvals}={},namespaceId){
 validateCertificateSourceWire(r);requireRole(actor,'owner');authorizeCommand(actor,'WF-27');
 requireThat(actor.id&&String(actor.id)===String(actor.originalActorId??actor.id)&&actor.networkId===r.networkId,'CERTIFICATE_SOURCE_FORBIDDEN','Нет доступа к пакету источника',403);
 try{
  const approval=approvals?.[r.batchId],profile=approvalProfile(approval);
  fail(approval.batchDigest===r.batchDigest&&hashValid(approval.manifestSHA256)&&Object.values(approval.proofs).every(hashValid));
  const uid=process.getuid();const absolute=path.resolve(root);fail(fs.realpathSync(absolute)===absolute&&!fs.lstatSync(absolute).isSymbolicLink());
  const runtime=path.join(absolute,'.runtime');fail(!fs.lstatSync(runtime).isSymbolicLink()&&fs.realpathSync(runtime)===runtime);
  const staging=path.join(runtime,'certificate-source-staging'),dir=path.join(staging,r.batchId);directory(staging,uid);const before=directory(dir,uid);fail(fs.realpathSync(dir)===dir&&fs.readdirSync(dir).sort().join(',')==='manifest.json,packet.json');
  const mbytes=bytes(path.join(dir,'manifest.json'),512*1024,uid),pbytes=bytes(path.join(dir,'packet.json'),2*1024*1024,uid);fail(hash(mbytes)===approval.manifestSHA256&&hash(pbytes)===r.batchDigest);
  const manifest=JSON.parse(mbytes.toString('utf8')),packet=JSON.parse(pbytes.toString('utf8'));
  exactKeys(manifest,['version','batchId','packetSHA256','networkId','namespaceId','authorizedActorId','sourceTenant','originalCutoff','rowCount','proofs'],['sourceProfile']);exactKeys(manifest.proofs,profile.proofKeys);
  fail(profile.fresh?manifest.sourceProfile===approval.sourceProfile:!Object.hasOwn(manifest,'sourceProfile'));
  if(profile.fresh)certificateSourceProofs(approval.sourceProfile,manifest.proofs);
  fail(manifest.version===1&&manifest.batchId===r.batchId&&manifest.packetSHA256===r.batchDigest&&manifest.networkId===r.networkId&&manifest.namespaceId===String(namespaceId)&&manifest.authorizedActorId===actor.id&&manifest.sourceTenant==='624783'&&Number.isSafeInteger(manifest.rowCount)&&manifest.rowCount>0&&manifest.rowCount<=25&&profile.proofKeys.every(k=>manifest.proofs[k]===approval.proofs[k]));instantMs(manifest.originalCutoff);
  exactKeys(packet,['version','rows']);fail(packet.version===1&&Array.isArray(packet.rows)&&packet.rows.length===manifest.rowCount);
  const after=directory(dir,uid);fail(after.dev===before.dev&&after.ino===before.ino&&fs.realpathSync(dir)===dir);
  return immutable({manifest,rows:packet.rows});
 }catch{fail(false);}
}
