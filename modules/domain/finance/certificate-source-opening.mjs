import {certificateSourceProfile} from './certificate-source-profiles.mjs';
import {check,exactKeys,exactCode,hash,hashValid,recordId,minor,positiveMinor,instantMs,validDateLocal,certificateDigest,immutable,verifyCertificateRulesSnapshot,certificateTimeEligibility} from './certificate-rules.mjs';

export const CERTIFICATE_REGISTRY_SHA256='8077330bdd4826015ec346d70ce59f1088336488de7b8ddd8f1028279fc4ea7a';
export const CERTIFICATE_IDENTITY_SHA256='87e04f8699bedf1b032bef2807a44b6f9440987d7409594a43239bf790376862';
const STATES=['active','exhausted','expired','frozen','cancelled','unknown'];
const nullableProof=value=>value===null||hashValid(value);

// Private evidence in / private validated evidence out. Never use this returned
// snapshot directly as an ordinary API, audit, workflow receipt or issuer body.
export function validateCertificateSourceOpening(value,options={}) {
  exactKeys(value,['version','source','rules','rulesDigest','current','buyer','financial','history'],['sourceSaleDateLocal']);
  check(value.version===1,'CERTIFICATE_OPENING_VERSION_INVALID');
  const profile=certificateSourceProfile(options.sourceProfile);
  const source=value.source;exactKeys(source,['system','tenant','instanceId','typeId','typeProofSHA256','registryFileSHA256','identityProofSHA256','code','exportCode','codeSHA256','exportCodeSHA256','lexemeException']);
  check(source.system==='yclients'&&source.tenant==='624783'&&recordId(source.instanceId)&&recordId(source.typeId)&&source.registryFileSHA256===profile.registrySHA256&&source.identityProofSHA256===profile.identitySHA256&&nullableProof(source.typeProofSHA256),'CERTIFICATE_SOURCE_IDENTITY_INVALID');
  exactCode(source.code);exactCode(source.exportCode);
  check(hash(source.code)===source.codeSHA256&&hash(source.exportCode)===source.exportCodeSHA256&&typeof source.lexemeException==='boolean'&&source.lexemeException===(source.code!==source.exportCode),'CERTIFICATE_SOURCE_CODE_INVALID');
  // Caller loads this reference from the independently pinned 713-ID map. A
  // caller-provided code or self-declared verified flag is insufficient.
  const identity=options.identity;
  check(identity&&identity.sourceTenant===source.tenant&&identity.sourceInstanceID===source.instanceId&&identity.identityProofSHA256===profile.identitySHA256&&identity.sourceUICodeSHA256===source.codeSHA256&&identity.exportCodeSHA256===source.exportCodeSHA256&&identity.lexemeException===source.lexemeException,'CERTIFICATE_IDENTITY_REFERENCE_MISMATCH');
  const validated=verifyCertificateRulesSnapshot(value.rules,{expectedDigest:options.expectedRulesDigest,trustedProofSHA256:options.trustedRulesProofSHA256});
  check(value.rulesDigest===validated.digest&&value.rules.verification.source?.typeId===source.typeId,'CERTIFICATE_SOURCE_TYPE_MISMATCH');
  const current=value.current;exactKeys(current,['asOf','balanceMinor','nominalMinor','state','expiresAt','confirmation']);
  instantMs(current.asOf);check(minor(current.balanceMinor)&&positiveMinor(current.nominalMinor)&&STATES.includes(current.state),'CERTIFICATE_CURRENT_VALUES_INVALID');
  if(current.expiresAt!==null)instantMs(current.expiresAt);
  exactKeys(current.confirmation,['balanceSHA256','stateSHA256','expirySHA256']);
  check(Object.values(current.confirmation).every(nullableProof),'CERTIFICATE_CURRENT_PROOF_INVALID');
  const buyer=value.buyer;exactKeys(buyer,['state'],['clientId','proofSHA256']);
  check(buyer.state==='confirmed'?recordId(buyer.clientId)&&hashValid(buyer.proofSHA256):buyer.state==='unknown'&&!Object.hasOwn(buyer,'clientId')&&!Object.hasOwn(buyer,'proofSHA256'),'CERTIFICATE_BUYER_PROOF_INVALID');
  const financial=value.financial;exactKeys(financial,['basis'],['considerationMinor','proofSHA256']);
  check(financial.basis==='unresolved'?!Object.hasOwn(financial,'considerationMinor')&&!Object.hasOwn(financial,'proofSHA256'):financial.basis==='confirmed'&&minor(financial.considerationMinor)&&BigInt(financial.considerationMinor)>=0n&&hashValid(financial.proofSHA256),'CERTIFICATE_CONSIDERATION_INVALID');
  exactKeys(value.history,['status','proofSHA256']);check(['matches','difference'].includes(value.history.status)&&hashValid(value.history.proofSHA256),'CERTIFICATE_HISTORY_PROOF_INVALID');
  if(Object.hasOwn(value,'sourceSaleDateLocal'))check(validDateLocal(value.sourceSaleDateLocal),'CERTIFICATE_SOURCE_DATE_INVALID');
  const reasons=[];
  if(profile.fresh){
    if(source.typeProofSHA256!==profile.visibleTypeFormsSHA256)reasons.push('FRESH_SOURCE_TYPE_PROOF_UNCONFIRMED');
    if(source.lexemeException)reasons.push('FRESH_SOURCE_LEXEME_REVIEW_REQUIRED');
    if(value.history.status!=='matches')reasons.push('FRESH_SOURCE_HISTORY_REVIEW_REQUIRED');
    if(value.financial.basis!=='unresolved')reasons.push('FRESH_SOURCE_FINANCIAL_BASIS_UNSUPPORTED');
    const expiry=options.currentReference?.instanceExpiryEvidence;
    const confirmed=expiry&&hashValid(expiry.proofSHA256)&&expiry.proofSHA256===current.confirmation.expirySHA256&&(current.expiresAt===null?['explicit_no_override_unlimited','explicit_instance_unlimited'].includes(expiry.kind)&&Object.keys(expiry).sort().join(',')==='kind,proofSHA256':expiry.kind==='exact_expiry_instant'&&expiry.expiresAt===current.expiresAt&&Object.keys(expiry).sort().join(',')==='expiresAt,kind,proofSHA256');
    if(!confirmed)reasons.push('FRESH_SOURCE_INSTANCE_EXPIRY_UNCONFIRMED');
  }
  if(!source.typeProofSHA256)reasons.push('SOURCE_TYPE_UNCONFIRMED');
  else {
    const reference=options.sourceTypeReference;
    exactKeys(reference,['sourceTenant','sourceInstanceID','typeId','proofSHA256']);
    check(reference.sourceTenant===source.tenant&&reference.sourceInstanceID===source.instanceId&&reference.typeId===source.typeId&&reference.proofSHA256===source.typeProofSHA256,'CERTIFICATE_TYPE_REFERENCE_MISMATCH');
  }
  if(!current.confirmation.balanceSHA256)reasons.push('SOURCE_BALANCE_UNCONFIRMED');
  if(!current.confirmation.stateSHA256)reasons.push('SOURCE_STATE_UNCONFIRMED');
  if(!current.confirmation.expirySHA256)reasons.push('SOURCE_EXPIRY_UNCONFIRMED');
  if(Object.values(current.confirmation).every(hashValid)){
    const reference=options.currentReference;
    check(reference&&reference.confirmation&&reference.sourceInstanceId===source.instanceId&&reference.sourceTenant===source.tenant&&['asOf','balanceMinor','nominalMinor','state','expiresAt'].every(key=>reference[key]===current[key])&&certificateDigest(reference.confirmation)===certificateDigest(current.confirmation),'CERTIFICATE_CURRENT_REFERENCE_MISMATCH');
  }
  if(buyer.state==='confirmed')check(options.buyerReference?.clientId===buyer.clientId&&options.buyerReference?.proofSHA256===buyer.proofSHA256,'CERTIFICATE_BUYER_REFERENCE_MISMATCH');
  if(financial.basis==='confirmed')check(options.financialReference?.considerationMinor===financial.considerationMinor&&options.financialReference?.proofSHA256===financial.proofSHA256,'CERTIFICATE_FINANCIAL_REFERENCE_MISMATCH');
  if(BigInt(current.balanceMinor)<0n)reasons.push('SOURCE_BALANCE_NEGATIVE');
  if(BigInt(current.balanceMinor)===0n)reasons.push('SOURCE_BALANCE_ZERO');
  if(BigInt(current.balanceMinor)>BigInt(current.nominalMinor))reasons.push('SOURCE_BALANCE_EXCEEDS_NOMINAL');
  if(current.nominalMinor!==validated.rules.nominalMinor)reasons.push('SOURCE_NOMINAL_RULE_MISMATCH');
  if(current.state!=='active')reasons.push('SOURCE_STATE_UNSPENDABLE');
  if(buyer.state!=='confirmed')reasons.push(validated.rules.mode==='named'?'NAMED_BUYER_UNCONFIRMED':'SOURCE_BUYER_LINK_UNCONFIRMED');
  // Readiness is time-dependent; the private immutable source digest is not.
  const time=certificateTimeEligibility(validated.rules,{now:options.now,targetAt:options.targetAt,expiresAt:current.expiresAt});
  if(instantMs(current.asOf)>instantMs(options.now))reasons.push('SOURCE_ASOF_FUTURE');
  if(!time.eligible)reasons.push(time.reason);
  const snapshot=immutable(structuredClone(value));
  return immutable({snapshot,digest:certificateDigest(snapshot),sourceKey:`yclients:624783:certificate:${source.instanceId}`,readiness:reasons.length?'held':'reviewed',reasons,
    monetaryBasis:reasons.length?null:{unitKind:'money',openingRemainingMinor:current.balanceMinor,nominalMinor:current.nominalMinor,considerationMinor:financial.basis==='confirmed'?financial.considerationMinor:null,financialBasis:financial.basis},
    createsSale:false,createsCash:false,grantsAuthorization:false});
}

// Replay of an import is not a top-up. This is a proposed preflight decision,
// not a writer: the future importer must enforce its unique identity under lock.
export function preserveCertificateOpening(existing,validated) {
  check(validated?.snapshot?.source&&hashValid(validated.digest)&&certificateDigest(validated.snapshot)===validated.digest&&validated.sourceKey===`yclients:624783:certificate:${validated.snapshot.source.instanceId}`&&['held','reviewed'].includes(validated.readiness),'CERTIFICATE_VALIDATED_OPENING_REQUIRED');
  if(existing===null)return immutable({action:'review_new',readiness:validated.readiness});
  exactKeys(existing,['sourceKey','sourceSnapshotDigest','openingRemainingMinor','currentRemainingMinor','state']);
  check(existing.sourceKey===validated.sourceKey&&hashValid(existing.sourceSnapshotDigest)&&minor(existing.openingRemainingMinor)&&BigInt(existing.openingRemainingMinor)>=0n&&minor(existing.currentRemainingMinor)&&BigInt(existing.currentRemainingMinor)>=0n&&BigInt(existing.currentRemainingMinor)<=BigInt(existing.openingRemainingMinor)&&STATES.includes(existing.state),'CERTIFICATE_EXISTING_OPENING_INVALID');
  const same=existing.sourceSnapshotDigest===validated.digest;
  if(same)check(existing.openingRemainingMinor===validated.snapshot.current.balanceMinor,'CERTIFICATE_EXISTING_OPENING_BALANCE_MISMATCH');
  return immutable({action:same?'preserve':'hold',reason:same?'SAME_IMPORT_PRESERVE_CURRENT':'SOURCE_OPENING_ALREADY_CAPTURED',currentRemainingMinor:existing.currentRemainingMinor,state:existing.state});
}

export function verifyCertificateOpeningUnit(validated,{product,unit,networkId,sourceSnapshot,privateIdentity,canonicalBuyerId}) {
  // Proposed record compatibility only: no DB lookup, actor ACL, locks or writes.
  check(validated?.snapshot&&certificateDigest(validated.snapshot)===validated.digest&&validated.readiness==='reviewed'&&validated.monetaryBasis,'CERTIFICATE_OPENING_HELD');
  const source=validated.snapshot,marker=product?.configuration_snapshot_json?.certificateOpening;
  check(recordId(networkId)&&recordId(product?.recordID)&&product.network_id===networkId&&product.kind==='certificate'&&recordId(canonicalBuyerId??source.buyer.clientId)&&product.client_id===(canonicalBuyerId??source.buyer.clientId)&&recordId(product.certificate_source_snapshot_id)&&product.sale_item_id==null,'CERTIFICATE_OPENING_PRODUCT_INVALID');
  exactKeys(privateIdentity,['networkId','productId','sourceTenant','sourceInstanceID','sourceCodeSHA256']);check(product.code==null&&privateIdentity.networkId===networkId&&privateIdentity.productId===product.recordID&&privateIdentity.sourceTenant===source.source.tenant&&privateIdentity.sourceInstanceID===source.source.instanceId&&privateIdentity.sourceCodeSHA256===source.source.codeSHA256,'CERTIFICATE_OPENING_CODE_MISMATCH');
  exactKeys(sourceSnapshot,['recordID','network_id','source_key','source_tenant','source_instance_id','opening_digest']);
  check(recordId(sourceSnapshot.recordID)&&sourceSnapshot.recordID===product.certificate_source_snapshot_id&&sourceSnapshot.network_id===networkId&&sourceSnapshot.source_key===validated.sourceKey&&sourceSnapshot.source_tenant===source.source.tenant&&sourceSnapshot.source_instance_id===source.source.instanceId&&sourceSnapshot.opening_digest===validated.digest,'CERTIFICATE_OPENING_SOURCE_REFERENCE_MISMATCH');
  check(product.configuration_snapshot_json?.origin==='yclients_certificate_opening_v1'&&marker?.sourceKey===validated.sourceKey&&marker?.snapshotDigest===validated.digest&&marker?.financialBasis===source.financial.basis&&product.configuration_snapshot_json.certificate?.rules&&certificateDigest(product.configuration_snapshot_json.certificate.rules)===source.rulesDigest,'CERTIFICATE_OPENING_MARKER_INVALID');
  check(instantMs(product.issued_at)===instantMs(source.current.asOf)&&(source.current.expiresAt===null?product.expires_at==null:instantMs(product.expires_at)===instantMs(source.current.expiresAt)),'CERTIFICATE_OPENING_TIME_INVALID');
  check(Array.isArray(product.allowed_branch_ids)&&certificateDigest([...product.allowed_branch_ids].sort())===certificateDigest([...source.rules.allowedBranchIds].sort()),'CERTIFICATE_OPENING_BRANCHES_INVALID');
  check(recordId(unit?.recordID)&&unit.network_id===networkId&&unit.client_product_id===product.recordID&&unit.unit_kind==='money'&&unit.issued_minor===source.current.balanceMinor&&minor(unit.remaining_minor)&&BigInt(unit.remaining_minor)>=0n&&BigInt(unit.remaining_minor)<=BigInt(unit.issued_minor)&&unit.service_id==null&&unit.allocated_revenue_minor==null,'CERTIFICATE_OPENING_UNIT_INVALID');
  return immutable({compatible:true,sourceKey:validated.sourceKey,financialBasis:source.financial.basis});
}
