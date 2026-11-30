import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';

export const SOURCE_OWNER_ALIAS_SHA256='59d0ca4449d0bd4cb463665b59d447a0d15694920241e57a401a3887e3b4c899';
const idPattern=/^[1-9][0-9]*$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fail=(ok,code)=>requireThat(ok,code,'Не подтверждено точное исходное имя владельца абонемента',409);
export const ownerAliasPhone=value=>{
 let digits=String(value??'').replace(/\D/g,'');
 if(digits.length===11&&digits[0]==='8')digits='7'+digits.slice(1);
 return /^7\d{10}$/.test(digits)?digits:null;
};
export const ownerAliasNameTokens=value=>{
 if(typeof value!=='string')return [];
 const normalized=value.normalize('NFKC').toLowerCase().replaceAll('ё','е').trim().replace(/\s+/gu,' ');
 const tokens=normalized.split(' ');
 return normalized&&!/[.\u2026]/u.test(normalized)&&tokens.length>=2?tokens.sort():[];
};
const instant=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))return null;
 const parsed=Date.parse(value);
 return Number.isFinite(parsed)&&new Date(parsed).toISOString().slice(0,19)===value.slice(0,19)?parsed:null;
};
const rawPhone=raw=>{
 fail(object(raw)&&Array.isArray(raw.cells)&&raw.cells.length===10&&raw.cells.every(cell=>typeof cell==='string'),
  'OPENING_OWNER_ALIAS_SOURCE_INSTANCE_INVALID');
 const attributes=Array.isArray(raw.ownerAttributes)?raw.ownerAttributes:Object.entries(raw.ownerAttributes??{});
 fail(attributes.every(pair=>Array.isArray(pair)&&pair.length===2),'OPENING_OWNER_ALIAS_SOURCE_INSTANCE_INVALID');
 const display=raw.cells[5].split(/\r?\n/u).map(line=>line.trim()).filter(Boolean)[0];
 const phones=[...new Set([...attributes.filter(pair=>pair[0]==='data-client_phone').map(pair=>ownerAliasPhone(pair[1])),ownerAliasPhone(display)].filter(Boolean))];
 fail(phones.length<=1,'OPENING_OWNER_ALIAS_SOURCE_PHONE_AMBIGUOUS');
 return phones[0]??null;
};

// The instances Map must come from the already byte-verified pinned package
// snapshot, not from the request's rawSourceJson. No CRM rows are read here.
export function inspectSourceOwnerAliases(document,instances,verifiedSha){
 fail(verifiedSha===SOURCE_OWNER_ALIAS_SHA256&&object(document)&&document.cursor===276&&Array.isArray(document.profiles)&&document.profiles.length===276,
  'OPENING_OWNER_ALIAS_PINNED_CAPTURE_REQUIRED');
 fail(instances instanceof Map,'OPENING_OWNER_ALIAS_SOURCE_INSTANCE_INVALID');
 const byPhone=new Map(),byInstance=new Map(),seen=new Set();let ignored=0;
 for(const profile of document.profiles){
  const id=profile?.sourceInstanceId,source=instances.get(id);
  fail(object(profile)&&typeof id==='string'&&idPattern.test(id)&&source&&!seen.has(id)&&
   profile.sourceHref===`https://yclients.ru/group_loyalty_abonements/show/624783/${id}`,'OPENING_OWNER_ALIAS_SOURCE_INSTANCE_INVALID');
  seen.add(id);
  fail(source.raw?.sourceHref===`/group_loyalty_abonements/show/624783/${id}`,'OPENING_OWNER_ALIAS_SOURCE_INSTANCE_INVALID');
  const capturedAt=instant(profile.capturedAt),sourceAt=instant(source.capturedAt);
  fail(capturedAt!==null&&sourceAt!==null&&capturedAt>=sourceAt&&capturedAt-sourceAt<=86400000,'OPENING_OWNER_ALIAS_CAPTURE_STALE');
  const phone=ownerAliasPhone(profile.normalizedPhone);
  if(!phone||!profile.fullName){byInstance.set(id,{sourceInstanceId:id,eligible:false});ignored++;continue;}
  fail(typeof profile.fullName==='string'&&ownerAliasPhone(profile.phone)===phone&&rawPhone(source.raw)===phone,'OPENING_OWNER_ALIAS_PHONE_SOURCE_MISMATCH');
  fail(Array.isArray(profile.names)&&profile.names.every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(value=>typeof value==='string')),
   'OPENING_OWNER_ALIAS_NAMES_INVALID');
  fail(profile.names.some(pair=>pair[1]===profile.fullName),'OPENING_OWNER_ALIAS_CURRENT_NAME_NOT_OBSERVED');
  const aliases=new Set(profile.names.map(pair=>ownerAliasNameTokens(pair[1])).filter(tokens=>tokens.length>0).map(tokens=>JSON.stringify(tokens)));
  const entry={sourceInstanceId:id,sourcePhone:phone,sha256:verifiedSha,aliases,eligible:aliases.size>0};
  byInstance.set(id,entry);
  if(!entry.eligible){ignored++;continue;}
  if(!byPhone.has(phone))byPhone.set(phone,[]);
  byPhone.get(phone).push(entry);
 }
 for(const entries of byPhone.values())entries.sort((a,b)=>BigInt(a.sourceInstanceId)<BigInt(b.sourceInstanceId)?-1:1);
 return{sha256:verifiedSha,byPhone,byInstance,profileCount:document.profiles.length,ignoredProfileCount:ignored};
}

export function loadSourceOwnerAliases(rawBytes,instances){
 fail(Buffer.isBuffer(rawBytes)&&rawBytes.length<=32*1024*1024,'OPENING_OWNER_ALIAS_PINNED_CAPTURE_REQUIRED');
 const verifiedSha=createHash('sha256').update(rawBytes).digest('hex');
 fail(verifiedSha===SOURCE_OWNER_ALIAS_SHA256,'OPENING_OWNER_ALIAS_PINNED_CAPTURE_REQUIRED');
 let document;try{document=JSON.parse(rawBytes.toString('utf8'));}catch{fail(false,'OPENING_OWNER_ALIAS_PINNED_CAPTURE_REQUIRED');}
 return inspectSourceOwnerAliases(document,instances,verifiedSha);
}

// Caller must first prove exactly one active phone owner in the current
// network and verify native client/contact revisions. This only verifies the
// targeted name-conflict exception; it does not identify or merge a client.
export function exactSourceOwnerAliasProof(aliases,sourcePhone,targetFullName,method){
 if(method!=='phone_unique_active'||aliases?.sha256!==SOURCE_OWNER_ALIAS_SHA256)return null;
 const phone=ownerAliasPhone(sourcePhone),tokens=ownerAliasNameTokens(targetFullName);
 if(!phone||!tokens.length)return null;
 const entry=(aliases.byPhone.get(phone)??[]).find(item=>item.aliases.has(JSON.stringify(tokens)));
 return entry?{sha256:SOURCE_OWNER_ALIAS_SHA256,sourceInstanceId:entry.sourceInstanceId,sourcePhone:phone}:null;
}

export function verifySourceOwnerAliasClaim(claim,{aliases,sourcePhone,targetFullName,method}){
 fail(object(claim)&&Object.keys(claim).length===3&&['sha256','sourceInstanceId','sourcePhone'].every(key=>Object.hasOwn(claim,key))&&
  claim.sha256===SOURCE_OWNER_ALIAS_SHA256&&typeof claim.sourceInstanceId==='string'&&idPattern.test(claim.sourceInstanceId)&&
  typeof claim.sourcePhone==='string'&&/^7\d{10}$/.test(claim.sourcePhone),'OPENING_OWNER_ALIAS_CLAIM_INVALID');
 fail(method==='phone_unique_active'&&ownerAliasPhone(sourcePhone)===claim.sourcePhone,'OPENING_OWNER_ALIAS_PHONE_SOURCE_MISMATCH');
 const verified=exactSourceOwnerAliasProof(aliases,sourcePhone,targetFullName,method);
 fail(verified&&verified.sourceInstanceId===claim.sourceInstanceId,'OPENING_OWNER_ALIAS_NAME_NOT_PROVEN');
 return verified;
}
