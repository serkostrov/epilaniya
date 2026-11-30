import {certificateSourceProfile,certificateSourceProofs} from './certificate-source-profiles.mjs';
import {loadCertificateSourceBatch} from './certificate-source-staging.mjs';
import {validateCertificateSourceOpening,preserveCertificateOpening,verifyCertificateOpeningUnit,CERTIFICATE_REGISTRY_SHA256,CERTIFICATE_IDENTITY_SHA256} from './certificate-source-opening.mjs';
import {exactKeys,hash,hashValid,recordId,certificateDigest,instantMs,validDateLocal,YCLIENTS_CONDITIONS_SHA256} from './certificate-rules.mjs';
import {canonicalCertificateBuyer,lockCertificateClients} from './certificate-settlement.mjs';
import {putCertificateIdentity,findCertificateIdentity} from './certificate-private-storage.mjs';
import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';

const fail=(ok,code='CERTIFICATE_SOURCE_RECONCILIATION_REQUIRED')=>requireThat(ok,code,'Импорт сертификатов требует проверки исходных доказательств',409);
const money=v=>typeof v==='string'&&/^(0|[1-9]\d*|-[1-9]\d*)$/.test(v)&&BigInt(v)<=999999999999999n&&BigInt(v)>=-999999999999999n;
const retired=r=>r?._retired===true;
const aliasWhere=id=>({source_system:'yclients',source_tenant:'624783',entity_kind:'certificate_source_snapshots',external_id:id});
function prepareRow(row,manifest,now){
 const profile=certificateSourceProofs(manifest.sourceProfile,manifest.proofs);
 exactKeys(row,['disposition','snapshot','references','templateId','templateRevision','clientRevision','exclusionProofSHA256'],['rawSource']);
 const raw=row.rawSource??{expiryLocalMinute:null,historyObservation:null};exactKeys(raw,['expiryLocalMinute','historyObservation']);
 fail(raw.expiryLocalMinute===null||typeof raw.expiryLocalMinute==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw.expiryLocalMinute)&&validDateLocal(raw.expiryLocalMinute.slice(0,10))&&Number(raw.expiryLocalMinute.slice(11,13))<24&&Number(raw.expiryLocalMinute.slice(14))<60);
 if(raw.historyObservation!==null){exactKeys(raw.historyObservation,['exportUsedMinor','exportRemainingMinor','currentRemainingMinor','proofSHA256']);fail(['exportUsedMinor','exportRemainingMinor','currentRemainingMinor'].every(k=>money(raw.historyObservation[k]))&&raw.historyObservation.proofSHA256===row.snapshot.history?.proofSHA256&&raw.historyObservation.currentRemainingMinor===row.snapshot.current?.balanceMinor);}
 fail(['working','excluded'].includes(row.disposition));
 if(row.disposition==='excluded'){
  fail(!profile.fresh);
  const s=row.snapshot;exactKeys(s,['version','source','current','buyer','history']);
  const source=s.source;exactKeys(source,['system','tenant','instanceId','typeId','typeProofSHA256','registryFileSHA256','identityProofSHA256','code','exportCode','codeSHA256','exportCodeSHA256','lexemeException']);
  exactKeys(row.references,['identity','sourceTypeReference','currentReference']);
  fail(s.version===1&&source.system==='yclients'&&source.tenant==='624783'&&recordId(source.instanceId)&&['226902','394352'].includes(source.typeId)&&hashValid(row.exclusionProofSHA256)&&row.templateId===null&&row.templateRevision===null&&row.clientRevision===null);
  fail(source.registryFileSHA256===profile.registrySHA256&&source.identityProofSHA256===profile.identitySHA256&&typeof source.code==='string'&&source.code.length>0&&source.code.length<=1000&&typeof source.exportCode==='string'&&source.exportCode.length>0&&source.exportCode.length<=1000&&!/[\u0000-\u001f\u007f]/.test(source.code)&&!/[\u0000-\u001f\u007f]/.test(source.exportCode)&&hash(source.code)===source.codeSHA256&&hash(source.exportCode)===source.exportCodeSHA256&&source.lexemeException===(source.code!==source.exportCode));
  const i=row.references.identity,t=row.references.sourceTypeReference,c=row.references.currentReference;
  exactKeys(i,['sourceTenant','sourceInstanceID','identityProofSHA256','sourceUICodeSHA256','exportCodeSHA256','lexemeException']);exactKeys(t,['sourceTenant','sourceInstanceID','typeId','proofSHA256']);
  fail(i.sourceTenant===source.tenant&&i.sourceInstanceID===source.instanceId&&i.identityProofSHA256===source.identityProofSHA256&&i.sourceUICodeSHA256===source.codeSHA256&&i.exportCodeSHA256===source.exportCodeSHA256&&i.lexemeException===source.lexemeException&&t.sourceTenant===source.tenant&&t.sourceInstanceID===source.instanceId&&t.typeId===source.typeId&&t.proofSHA256===source.typeProofSHA256&&hashValid(t.proofSHA256));
  exactKeys(s.current,['asOf','balanceMinor','nominalMinor','state','expiresAt','confirmation']);instantMs(s.current.asOf);fail(Date.parse(s.current.asOf)<=Date.parse(manifest.originalCutoff)&&money(s.current.balanceMinor)&&money(s.current.nominalMinor)&&BigInt(s.current.nominalMinor)>0n&&['active','exhausted','expired','frozen','cancelled','unknown'].includes(s.current.state));if(s.current.expiresAt!==null)instantMs(s.current.expiresAt);
  exactKeys(s.current.confirmation,['balanceSHA256','stateSHA256','expirySHA256']);fail(Object.values(s.current.confirmation).every(x=>x===null||hashValid(x)));
  fail(c&&c.sourceInstanceId===source.instanceId&&c.sourceTenant===source.tenant&&['asOf','balanceMinor','nominalMinor','state','expiresAt','confirmation'].every(k=>certificateDigest(c[k])===certificateDigest(s.current[k])));
  exactKeys(s.buyer,['state']);fail(s.buyer.state==='unknown');exactKeys(s.history,['status','proofSHA256']);fail(['matches','difference'].includes(s.history.status)&&hashValid(s.history.proofSHA256));
  return{row,validated:{snapshot:s,digest:certificateDigest(s),sourceKey:`yclients:624783:certificate:${source.instanceId}`,readiness:'held',reasons:['SOURCE_TYPE_EXCLUDED']}};
 }
 exactKeys(row.references,['identity','expectedRulesDigest','trustedRulesProofSHA256'],['sourceTypeReference','currentReference','buyerReference','financialReference']);
 const validated=validateCertificateSourceOpening(row.snapshot,{...row.references,sourceProfile:manifest.sourceProfile,now,targetAt:now});
 fail(validated.snapshot.financial.basis!=='confirmed'||money(validated.snapshot.financial.considerationMinor)&&BigInt(validated.snapshot.financial.considerationMinor)>=0n);
 fail(Date.parse(validated.snapshot.current.asOf)<=Date.parse(manifest.originalCutoff)&&money(validated.snapshot.current.balanceMinor)&&money(validated.snapshot.current.nominalMinor)&&manifest.proofs.registry===profile.registrySHA256&&manifest.proofs.identity===profile.identitySHA256&&manifest.proofs.conditions===profile.conditionsSHA256);
 fail(row.exclusionProofSHA256===null&&(validated.snapshot.buyer.state!=='confirmed'?row.clientRevision===null:Number.isSafeInteger(row.clientRevision)&&row.clientRevision>0));
 fail(validated.readiness!=='reviewed'||recordId(row.templateId)&&Number.isSafeInteger(row.templateRevision)&&row.templateRevision>0);
 return{row,validated};
}
function schema(tx){
 // An explicit reviewed native/design migration is required; never invent a
 // public code or native FileID to satisfy an older required field.
 const product=tx.module('client_products').definition,run=tx.module('import_runs').definition;
 fail(product.fields.find(f=>f.name==='code')?.required===false&&run.fields.find(f=>f.name==='source_files')?.required===false,'CERTIFICATE_SOURCE_SCHEMA_REQUIRED');
 fail(['certificate_source_snapshots','external_ids','client_products','client_product_units','product_movements'].every(h=>tx.module(h).definition),'CERTIFICATE_SOURCE_SCHEMA_REQUIRED');
}
export async function assertCertificateSourceReplay(tx,actor,r,staging){return loadCertificateSourceBatch(r,actor,staging,tx.registry.namespaceID);}
export async function writeCertificateSourceOpening(tx,actor,r,{staging,now=new Date().toISOString(),validateOnly=false}={}){
 const packet=await assertCertificateSourceReplay(tx,actor,r,staging);instantMs(now);schema(tx);
 const profile=certificateSourceProofs(packet.manifest.sourceProfile,packet.manifest.proofs);
 let rows;try{rows=packet.rows.map(row=>prepareRow(row,packet.manifest,now));}catch(e){if(e?.code==='CERTIFICATE_SOURCE_RECONCILIATION_REQUIRED')throw e;fail(false);}
 fail(new Set(rows.map(x=>x.validated.snapshot.source.instanceId)).size===rows.length);
 // Discover canonical clients without row locks. Lock both ends of an accepted
 // merge in a single sorted set, then recheck the canonical result and revisions.
 await tx.lock(`import:${tx.networkId}:yclients:624783`);
 const clients=new Map();for(const x of rows){const buyer=x.validated.snapshot.buyer;if(buyer.state==='confirmed')clients.set(buyer.clientId,await canonicalCertificateBuyer(tx,buyer.clientId));}
 await lockCertificateClients(tx,[...clients.keys(),...clients.values()]);
 for(const x of rows){const buyer=x.validated.snapshot.buyer;if(buyer.state==='confirmed'){fail(await canonicalCertificateBuyer(tx,buyer.clientId)===clients.get(buyer.clientId));const client=await tx.get('clients',clients.get(buyer.clientId),{lock:true});requireRecord(actor,client);fail(client.revision===x.row.clientRevision);x.clientId=client.recordID;}}
 await tx.lock(`certificate-identity-network:${tx.networkId}`);
 const runtime=tx.certificateRuntime;
 const prepared=[];
 for(const x of [...rows].sort((a,b)=>BigInt(a.validated.snapshot.source.instanceId)<BigInt(b.validated.snapshot.source.instanceId)?-1:1)){
  const source=x.validated.snapshot.source;
  for(const branch of x.validated.snapshot.rules?.allowedBranchIds??[]){requireBranch(actor,branch);await tx.get('branches',branch);}
  const snapshots=await tx.permanentCertificateRecords('certificate_source_snapshots',{source_tenant:'624783',source_instance_id:source.instanceId});
  const aliases=await tx.permanentCertificateRecords('external_ids',aliasWhere(source.instanceId));fail(snapshots.length<=1&&aliases.length<=1);
  const existing=snapshots[0];fail(!retired(existing)&&!retired(aliases[0]),'CERTIFICATE_SOURCE_RETIRED');
  if(existing){
   fail(aliases.length===1&&aliases[0].target_module==='certificate_source_snapshots'&&aliases[0].target_record_id===existing.recordID&&existing.source_key===x.validated.sourceKey&&existing.opening_digest===x.validated.digest);
   const products=await tx.permanentCertificateRecords('client_products',{certificate_source_snapshot_id:existing.recordID});fail(products.length<=1&&!retired(products[0]),'CERTIFICATE_SOURCE_RETIRED');
   if(products.length){
    fail(existing.readiness==='reviewed'&&runtime&&x.clientId);const product=products[0],units=await tx.permanentCertificateRecords('client_product_units',{client_product_id:product.recordID});fail(units.length===1&&!retired(units[0]));const unit=units[0];
    const decision=preserveCertificateOpening({sourceKey:existing.source_key,sourceSnapshotDigest:existing.opening_digest,openingRemainingMinor:unit.issued_minor,currentRemainingMinor:unit.remaining_minor,state:product.state},x.validated);fail(decision.action==='preserve');
    const identity=await findCertificateIdentity(tx,runtime.codec,{code:source.code,networkId:tx.networkId,lookupKeyVersion:runtime.lookupKeyVersion});fail(identity?.productId===product.recordID);
    // Preserve spent/exhausted/frozen/expired state even when readiness is now
    // time-held. Compatibility checks use the original pinned capture instant.
    const original=validateCertificateSourceOpening(x.row.snapshot,{...x.row.references,sourceProfile:packet.manifest.sourceProfile,now:x.row.snapshot.current.asOf,targetAt:x.row.snapshot.current.asOf});
    verifyCertificateOpeningUnit(original,{product,unit,networkId:tx.networkId,canonicalBuyerId:x.clientId,privateIdentity:{networkId:tx.networkId,productId:product.recordID,sourceTenant:'624783',sourceInstanceID:source.instanceId,sourceCodeSHA256:source.codeSHA256},sourceSnapshot:{recordID:existing.recordID,network_id:existing.network_id,source_key:existing.source_key,source_tenant:existing.source_tenant,source_instance_id:existing.source_instance_id,opening_digest:existing.opening_digest}});
   }else fail(existing.readiness==='held');
   prepared.push({...x,preserve:true});continue;
  }
  fail(!aliases.length);
  // Fresh held rows cannot create placeholder snapshots. Exact existing openings
  // above still preserve spent/expired state without any top-up or reactivation.
  fail(!profile.fresh||x.validated.readiness==='reviewed'&&x.validated.snapshot.financial.basis==='unresolved','CERTIFICATE_FRESH_SOURCE_HELD');
  fail(!profile.fresh||x.clientId===x.validated.snapshot.buyer.clientId,'CERTIFICATE_FRESH_BUYER_REVIEW_REQUIRED');
  if(x.validated.readiness==='reviewed'){
   fail(runtime?.codec&&runtime.lookupKeyVersion,'CERTIFICATE_PRIVATE_UNAVAILABLE');
   const template=await tx.get('product_templates',x.row.templateId,{lock:'share'});requireRecord(actor,template);
   fail((profile.fresh?template.active===false&&template.price_minor==='0'&&template.installments_allowed===false:template.active===true)&&template.kind==='certificate'&&template.revision===x.row.templateRevision&&certificateDigest(template.certificate_rules_json?.rules)===x.validated.snapshot.rulesDigest&&template.certificate_rules_json?.proofSHA256===x.row.references.trustedRulesProofSHA256);
   x.template=template;
   fail(!(await findCertificateIdentity(tx,runtime.codec,{code:source.code,networkId:tx.networkId,lookupKeyVersion:runtime.lookupKeyVersion})),'CERTIFICATE_SOURCE_CODE_CONFLICT');
  }
  prepared.push(x);
 }
 // No business writes before the entire batch passes identity/digest/current
 // scope checks. Engine business_effects SAVEPOINT owns all subsequent writes.
 if(validateOnly)return{validated:true};
 tx.certificateSourceBatch={batchId:r.batchId,batchDigest:r.batchDigest,manifestSHA256:staging.approvals[r.batchId].manifestSHA256};
 const count={created:0,preserved:0,held:0,issued:0,coverageIssues:0};
 const run=await tx.create('import_runs',{source_system:'yclients',source_files:[],source_checksums_json:tx.certificateSourceBatch,mapping_version:'yclients-certificate-source-v1',mode:'certificate_source_opening',state:'succeeded',counts_json:{},issues_json:[],approved_by:actor.id,started_at:now,finished_at:now});
 for(const x of prepared){
  if(x.preserve){count.preserved++;continue;}
  const s=x.validated.snapshot,source=s.source;
  const record=await tx.create('certificate_source_snapshots',{import_run_id:run.recordID,operation_id:tx.operationId,source_system:'yclients',source_tenant:'624783',source_instance_id:source.instanceId,source_key:x.validated.sourceKey,source_type_id:source.typeId,source_file_sha256:source.registryFileSHA256,identity_proof_sha256:source.identityProofSHA256,captured_at:s.current.asOf,client_id:x.clientId,allowed_branch_ids:s.rules?.allowedBranchIds??[],source_status:s.current.state,readiness:x.validated.readiness,opening_digest:x.validated.digest,opening_proof_json:{snapshot:s,references:x.row.references,...(profile.fresh?{sourceProfile:packet.manifest.sourceProfile}:{})},raw_source_json:{history:s.history,reasons:x.validated.reasons,exclusionProofSHA256:x.row.exclusionProofSHA256,source:x.row.rawSource??{expiryLocalMinute:null,historyObservation:null}}});
  await tx.create('external_ids',{...aliasWhere(source.instanceId),target_module:'certificate_source_snapshots',target_record_id:record.recordID,import_run_id:run.recordID});count.created++;
  if(x.validated.readiness==='held'){count.held++;continue;}
  const safe={rules:s.rules,rulesDigest:s.rulesDigest,rulesProofSHA256:x.row.references.trustedRulesProofSHA256,originalBuyerClientId:s.buyer.clientId,basis:{state:'unverified',nominalMinor:s.current.nominalMinor,openingUsedMinor:String(BigInt(s.current.nominalMinor)-BigInt(s.current.balanceMinor)),reason:'SOURCE_RECOGNITION_UNVERIFIED'}};
  const product=await tx.create('client_products',{client_id:x.clientId,template_id:x.template.recordID,kind:'certificate',name_snapshot:x.template.name,issued_at:s.current.asOf,expires_at:s.current.expiresAt,allowed_branch_ids:s.rules.allowedBranchIds,configuration_snapshot_json:{origin:'yclients_certificate_opening_v1',certificateOpening:{sourceKey:x.validated.sourceKey,snapshotDigest:x.validated.digest,financialBasis:s.financial.basis},certificate:safe},state:'active',operation_id:tx.operationId,certificate_source_snapshot_id:record.recordID});
  const unit=await tx.create('client_product_units',{client_product_id:product.recordID,unit_kind:'money',issued_minor:s.current.balanceMinor,remaining_minor:s.current.balanceMinor});
  await putCertificateIdentity(tx,runtime.codec,{code:source.code,lookupKeyVersion:runtime.lookupKeyVersion,binding:{networkId:tx.networkId,productId:product.recordID,originalIdentity:{kind:'source',sourceSystem:'yclients',sourceTenant:'624783',sourceInstanceID:source.instanceId}}});
  await tx.create('product_movements',{unit_id:unit.recordID,kind:'issue',amount_minor:s.current.balanceMinor,occurred_at:s.current.asOf,operation_id:tx.operationId});
  await tx.audit('client_products',product.recordID,'certificate_source_opening',null,{module:'client_products',recordID:product.recordID,kind:'certificate'},'certificate source opening');count.issued++;count.coverageIssues++;
 }
 await tx.update('import_runs',run.recordID,{counts_json:count});
 return{importRunId:run.recordID,...count};
}
