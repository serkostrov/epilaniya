import {createHash} from 'node:crypto';

// These helpers validate evidence supplied by a trusted caller. They grant no
// rights, perform no lookup, and create no financial or operational records.
export class CertificateProofError extends Error {
  constructor(code) { super(code); this.name='CertificateProofError'; this.code=code; }
}
export const check=(condition,code)=>{if(!condition)throw new CertificateProofError(code);};
export const hash=value=>createHash('sha256').update(value).digest('hex');
export const hashValid=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const recordId=value=>typeof value==='string'&&/^[1-9][0-9]*$/.test(value)&&BigInt(value)<=9223372036854775807n;
export const minor=value=>typeof value==='string'&&/^(0|[1-9][0-9]*|-[1-9][0-9]*)$/.test(value);
export const positiveMinor=value=>minor(value)&&BigInt(value)>0n;
export function exactKeys(value,required,optional=[]) {
  check(value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype,'CERTIFICATE_OBJECT_INVALID');
  check(required.every(key=>Object.hasOwn(value,key))&&Object.keys(value).every(key=>required.includes(key)||optional.includes(key)),'CERTIFICATE_FIELDS_INVALID');
}
export function exactCode(value) {
  check(typeof value==='string'&&value.length>0&&value.length<=1000&&!/[\u0000-\u001f\u007f]/.test(value),'CERTIFICATE_CODE_INVALID');
  return value;
}
function stable(value) {
  if(Array.isArray(value))return value.map(stable);
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
export const certificateDigest=value=>hash(JSON.stringify(stable(value)));
export function immutable(value) {
  if(value!==null&&typeof value==='object'){for(const child of Object.values(value))immutable(child);Object.freeze(value);}
  return value;
}
export function validDateLocal(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const [year,month,day]=value.split('-').map(Number);
  if(year<1000||month<1||month>12||day<1)return false;
  const days=new Date(Date.UTC(year,month,0)).getUTCDate();return day<=days;
}
export function instantMs(value) {
  check(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&validDateLocal(value.slice(0,10)),'CERTIFICATE_INSTANT_INVALID');
  const hour=Number(value.slice(11,13)),minute=Number(value.slice(14,16)),second=Number(value.slice(17,19));
  check(hour<24&&minute<60&&second<60,'CERTIFICATE_INSTANT_INVALID');
  if(!value.endsWith('Z')){const offset=value.slice(-5),h=Number(offset.slice(0,2)),m=Number(offset.slice(3));check(h<=14&&m<60&&(h<14||m===0),'CERTIFICATE_INSTANT_INVALID');}
  const result=Date.parse(value);check(Number.isFinite(result),'CERTIFICATE_INSTANT_INVALID');return result;
}

export const YCLIENTS_CONDITIONS_SHA256='90e16bcde11831cdf983967ddf1f587a8987a6f7f10e9101687767912f1494e6';
// Type identity and typed values only. No source codes, buyers or instance data.
const SOURCE_TYPES={
  '676593':['bearer','1000000',null],'676584':['bearer','600000',null],
  '676581':['named','300000',null],'583146':['named','500000',30],
  '217131':['bearer','350000',null],'216197':['bearer','500000',null],
  '216196':['bearer','300000',null],'216129':['bearer','200000',null],
  '216128':['bearer','100000',null],'226747':['bearer','150000',null],
};

export function validateCertificateRules(value,{trustedProofSHA256}={}) {
  exactKeys(value,['version','ruleVersion','mode','nominalMinor','targets','multiple','allowedBranchIds','expiry','verification']);
  check(value.version===1&&typeof value.ruleVersion==='string'&&/^[1-9][0-9]{0,63}$/.test(value.ruleVersion)&&['named','bearer'].includes(value.mode)&&positiveMinor(value.nominalMinor),'CERTIFICATE_RULES_INVALID');
  check(Array.isArray(value.targets)&&value.targets.length===2&&new Set(value.targets).size===2&&value.targets.includes('services')&&value.targets.includes('retail')&&value.multiple===true,'CERTIFICATE_TARGETS_INVALID');
  check(Array.isArray(value.allowedBranchIds)&&value.allowedBranchIds.length>0&&value.allowedBranchIds.length<=1000&&value.allowedBranchIds.every(recordId)&&new Set(value.allowedBranchIds).size===value.allowedBranchIds.length,'CERTIFICATE_BRANCHES_INVALID');
  exactKeys(value.expiry,['kind'],['days']);
  check(value.expiry.kind==='unlimited'?!Object.hasOwn(value.expiry,'days'):value.expiry.kind==='from_sale'&&Number.isSafeInteger(value.expiry.days)&&value.expiry.days>0,'CERTIFICATE_EXPIRY_RULE_INVALID');
  exactKeys(value.verification,['state','proofSHA256'],['source']);
  check(hashValid(trustedProofSHA256)&&value.verification.state==='verified'&&value.verification.proofSHA256===trustedProofSHA256,'CERTIFICATE_RULES_UNVERIFIED');
  if(value.verification.source){
    const source=value.verification.source;exactKeys(source,['system','tenant','typeId']);
    check(source.system==='yclients'&&source.tenant==='624783'&&Object.hasOwn(SOURCE_TYPES,source.typeId)&&trustedProofSHA256===YCLIENTS_CONDITIONS_SHA256,'CERTIFICATE_SOURCE_RULES_UNVERIFIED');
    const [mode,nominal,days]=SOURCE_TYPES[source.typeId];
    check(value.mode===mode&&value.nominalMinor===nominal&&(days===null?value.expiry.kind==='unlimited':value.expiry.kind==='from_sale'&&value.expiry.days===days),'CERTIFICATE_SOURCE_RULES_MISMATCH');
  }
  // Branch references still require an independently reviewed source→native map.
  return immutable(structuredClone(value));
}
export function snapshotCertificateRules(value,options) {
  const rules=validateCertificateRules(value,options);
  return immutable({rules,digest:certificateDigest(rules)});
}
export function verifyCertificateRulesSnapshot(value,{expectedDigest,...options}={}) {
  check(hashValid(expectedDigest),'CERTIFICATE_RULES_DIGEST_REQUIRED');
  const result=snapshotCertificateRules(value,options);
  check(result.digest===expectedDigest,'CERTIFICATE_RULES_CHANGED');return result;
}
export function certificateTimeEligibility(rules,{now,targetAt,expiresAt}) {
  const at=instantMs(now),target=instantMs(targetAt);
  // Never derive an instant from a source sale date or from a type's day count.
  if(expiresAt===null)return rules.expiry.kind==='unlimited'?immutable({eligible:true}):immutable({eligible:false,reason:'CERTIFICATE_EXPIRY_UNCONFIRMED'});
  const expiry=instantMs(expiresAt);
  return immutable(expiry>Math.max(at,target)?{eligible:true}:{eligible:false,reason:'CERTIFICATE_EXPIRED'});
}
export function certificateRulesPermitTarget(rules,{branchId,targetKind}) {
  // Rules compatibility only; actor/network/module/record ACL is not checked.
  return recordId(branchId)&&['services','retail'].includes(targetKind)&&rules.allowedBranchIds.includes(branchId)&&rules.targets.includes(targetKind);
}
