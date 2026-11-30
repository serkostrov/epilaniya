import {CertificatePrivateUnavailable,certificateWireDigest,newCertificateOpaqueHandle} from './certificate-private-codec.mjs';

const MAX=9223372036854775807n;
const id=v=>typeof v==='string'&&/^[1-9][0-9]*$/.test(v)&&v.length<=19&&BigInt(v)<=MAX;
const amount=v=>id(v)&&BigInt(v)<=999999999999999n;
const keyVersion=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const handle=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{32}$/.test(v);
const command=v=>typeof v==='string'&&/^WF-[0-9]{2}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);

export class CertificatePrivateStorageError extends Error {
  constructor(code){const conflict=code==='CERTIFICATE_PRIVATE_CONFLICT';super(conflict?'Certificate private operation conflict':'Invalid certificate private storage input');this.name='CertificatePrivateStorageError';this.code=conflict?code:'CERTIFICATE_PRIVATE_INVALID';this.status=conflict?409:422;}
  toJSON(){return{code:this.code,status:this.status};}
}
const requireInput=value=>{if(!value)throw new CertificatePrivateStorageError();};
const conflict=value=>{if(!value)throw new CertificatePrivateStorageError('CERTIFICATE_PRIVATE_CONFLICT');};
const safe=fn=>async(...args)=>{try{return await fn(...args);}catch(error){if(error instanceof CertificatePrivateStorageError||error instanceof CertificatePrivateUnavailable)throw error;if(error?.code==='23505')throw new CertificatePrivateStorageError('CERTIFICATE_PRIVATE_CONFLICT');throw new CertificatePrivateUnavailable();}};
function fields(value){
  requireInput(value!==null&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype);
  const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(descriptors);
  requireInput(keys.every(k=>typeof k==='string'&&Object.hasOwn(descriptors[k],'value')&&descriptors[k].enumerable));return keys;
}
function closed(value,required,optional=[]){const keys=fields(value);requireInput(required.every(k=>Object.hasOwn(value,k))&&keys.every(k=>required.includes(k)||optional.includes(k)));return value;}
function transaction(tx,actor=false){requireInput(tx&&typeof tx.query==='function'&&typeof tx.lock==='function'&&id(tx.networkId)&&(!actor||id(tx.actorId)));}
function identityBinding(value){
  closed(value,['networkId','productId','originalIdentity']);requireInput(id(value.networkId)&&id(value.productId));
  const original=value.originalIdentity;fields(original);
  if(original.kind==='source'){closed(original,['kind','sourceSystem','sourceTenant','sourceInstanceID']);requireInput(original.sourceSystem==='yclients'&&id(original.sourceTenant)&&id(original.sourceInstanceID));}
  else{closed(original,['kind','issuanceOperationId']);requireInput(original.kind==='issued'&&id(original.issuanceOperationId));}
  return value;
}
const ID_FIELDS=['clientId','branchId','productId','unitId','receivableId','saleId','visitId'];
const REV_FIELDS=['expectedProductRevision','expectedUnitRevision','expectedReceivableRevision','expectedSaleRevision','expectedVisitRevision'];
const revision=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
function target(value){
  const keys=fields(value);requireInput(keys.length>0&&keys.every(k=>[...ID_FIELDS,...REV_FIELDS,'amountMinor','occurredAt','allocations'].includes(k)));
  for(const k of keys){
    const v=value[k];if(ID_FIELDS.includes(k))requireInput(id(v));
    else if(REV_FIELDS.includes(k))requireInput(revision(v));
    else if(k==='amountMinor')requireInput(amount(v));
    else if(k==='occurredAt')requireInput(typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
    else{
      requireInput(Array.isArray(v)&&Object.getPrototypeOf(v)===Array.prototype&&v.length>0&&v.length<=100);
      const d=Object.getOwnPropertyDescriptors(v);requireInput(Reflect.ownKeys(d).length===v.length+1&&Reflect.ownKeys(d).every(k=>typeof k==='string'&&Object.hasOwn(d[k],'value')));
      for(let i=0;i<v.length;i++){requireInput(Object.hasOwn(v,i));const a=v[i];closed(a,['receivableId','amountMinor','expectedRevision']);requireInput(id(a.receivableId)&&amount(a.amountMinor)&&revision(a.expectedRevision));}
    }
  }
  return value;
}
function intentBinding(value,full){
  closed(value,['networkId','actorId','command','operationKey','target',...(full?['wireDigest']:[])]);
  requireInput(id(value.networkId)&&id(value.actorId)&&command(value.command)&&typeof value.operationKey==='string'&&value.operationKey.length>=8&&Buffer.byteLength(value.operationKey)<=200&&Buffer.from(value.operationKey).toString()===value.operationKey);
  target(value.target);if(full)requireInput(digest(value.wireDigest));return value;
}
function stable(value){return Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;}
const json=value=>JSON.stringify(stable(value));
const same=(a,b)=>json(a)===json(b);
const identityColumns='network_id::text AS network_id,product_id::text AS product_id,lookup_key_version,lookup_digest,original_identity,envelope';
const intentColumns='network_id::text AS network_id,actor_id::text AS actor_id,operation_key,handle,command,binding,envelope';
const publicIdentity=row=>Object.freeze({networkId:row.network_id,productId:row.product_id,lookupKeyVersion:row.lookup_key_version});
function readIdentity(codec,row){
  try{
    requireInput(id(row.network_id)&&id(row.product_id)&&keyVersion(row.lookup_key_version)&&digest(row.lookup_digest));
    const binding=identityBinding({networkId:row.network_id,productId:row.product_id,originalIdentity:row.original_identity});
    const code=codec.openIdentity(row.envelope,binding),lookup=codec.lookupCode(code,{networkId:row.network_id,keyVersion:row.lookup_key_version});
    requireInput(lookup.digest===row.lookup_digest);return{binding,code};
  }catch{throw new CertificatePrivateUnavailable();}
}
function readIntentBinding(row){
  try{intentBinding(row.binding,true);requireInput(id(row.network_id)&&id(row.actor_id)&&handle(row.handle)&&row.network_id===row.binding.networkId&&row.actor_id===row.binding.actorId&&row.command===row.binding.command&&row.operation_key===row.binding.operationKey);return row.binding;}
  catch{throw new CertificatePrivateUnavailable();}
}

// Explicit future migration only. Module import performs zero SQL. Transaction,
// search_path and lifecycle belong to caller; no pool/commit/rollback/TTL here.
export const ensureCertificatePrivateStorage=safe(async tx=>{
  requireInput(tx&&typeof tx.query==='function');
  await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_certificate_identities (
    network_id bigint NOT NULL CHECK (network_id>0),product_id bigint NOT NULL CHECK (product_id>0),
    lookup_key_version text NOT NULL CHECK (lookup_key_version ~ '^[A-Za-z0-9_-]{1,64}$'),
    lookup_digest text NOT NULL CHECK (lookup_digest ~ '^[a-f0-9]{64}$'),
    original_identity jsonb NOT NULL CHECK (jsonb_typeof(original_identity)='object'),
    envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope)='object'),
    created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(network_id,product_id),UNIQUE(network_id,lookup_key_version,lookup_digest))`,[]);
  await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_certificate_intents (
    network_id bigint NOT NULL CHECK (network_id>0),operation_key text NOT NULL CHECK (char_length(operation_key)>=8 AND octet_length(operation_key)<=200),
    handle text NOT NULL UNIQUE CHECK (handle ~ '^[A-Za-z0-9_-]{32}$'),actor_id bigint NOT NULL CHECK (actor_id>0),
    command text NOT NULL CHECK (command ~ '^WF-[0-9]{2}$'),
    binding jsonb NOT NULL CHECK (jsonb_typeof(binding)='object'),envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope)='object'),
    created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(network_id,operation_key))`,[]);
});

export const putCertificateIdentity=safe(async(tx,codec,input)=>{
  closed(input,['code','binding','lookupKeyVersion']);transaction(tx);const binding=identityBinding(input.binding);
  requireInput(binding.networkId===tx.networkId&&keyVersion(input.lookupKeyVersion));
  const lookup=codec.lookupCode(input.code,{networkId:binding.networkId,keyVersion:input.lookupKeyVersion});
  await tx.lock(`certificate-identity-network:${binding.networkId}`);
  // No implicit mixed lookup generations: a migration must change the entire
  // index generation explicitly, outside this immutable preparation helper.
  const generations=(await tx.query('SELECT DISTINCT lookup_key_version FROM epilaniya_certificate_identities WHERE network_id=$1 LIMIT 2',[binding.networkId])).rows;
  conflict(generations.length===0||generations.length===1&&generations[0].lookup_key_version===input.lookupKeyVersion);
  const existing=(await tx.query(`SELECT ${identityColumns} FROM epilaniya_certificate_identities WHERE network_id=$1 AND product_id=$2`,[binding.networkId,binding.productId])).rows[0];
  if(existing){const original=readIdentity(codec,existing);conflict(same(original.binding,binding)&&original.code===input.code&&existing.lookup_key_version===input.lookupKeyVersion&&existing.lookup_digest===lookup.digest);return publicIdentity(existing);}
  const duplicate=(await tx.query('SELECT product_id::text AS product_id FROM epilaniya_certificate_identities WHERE network_id=$1 AND lookup_key_version=$2 AND lookup_digest=$3',[binding.networkId,input.lookupKeyVersion,lookup.digest])).rows[0];conflict(!duplicate);
  const envelope=codec.sealIdentity(input.code,binding);
  await tx.query('INSERT INTO epilaniya_certificate_identities(network_id,product_id,lookup_key_version,lookup_digest,original_identity,envelope) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)',[binding.networkId,binding.productId,input.lookupKeyVersion,lookup.digest,json(binding.originalIdentity),JSON.stringify(envelope)]);
  return Object.freeze({networkId:binding.networkId,productId:binding.productId,lookupKeyVersion:input.lookupKeyVersion});
});

export const findCertificateIdentity=safe(async(tx,codec,input)=>{
  closed(input,['code','networkId','lookupKeyVersion']);transaction(tx);requireInput(id(input.networkId)&&input.networkId===tx.networkId&&keyVersion(input.lookupKeyVersion));
  const lookup=codec.lookupCode(input.code,{networkId:input.networkId,keyVersion:input.lookupKeyVersion});
  const row=(await tx.query(`SELECT ${identityColumns} FROM epilaniya_certificate_identities WHERE network_id=$1 AND lookup_key_version=$2 AND lookup_digest=$3`,[input.networkId,input.lookupKeyVersion,lookup.digest])).rows[0];
  if(!row)return null;const original=readIdentity(codec,row);if(original.code!==input.code)throw new CertificatePrivateUnavailable();return publicIdentity(row);
});

export const prepareCertificateIntent=safe(async(tx,codec,input)=>{
  closed(input,['body','binding','wireRequestForHandle']);transaction(tx,true);const requested=intentBinding(input.binding,false);
  requireInput(tx.networkId===requested.networkId&&tx.actorId===requested.actorId&&typeof input.wireRequestForHandle==='function');
  await tx.lock(`certificate-intent:${requested.networkId}:${requested.operationKey}`);
  const row=(await tx.query(`SELECT ${intentColumns} FROM epilaniya_certificate_intents WHERE network_id=$1 AND operation_key=$2`,[requested.networkId,requested.operationKey])).rows[0];
  const chosen=row?row.handle:newCertificateOpaqueHandle();requireInput(handle(chosen));
  const wire=input.wireRequestForHandle(chosen);fields(wire);
  requireInput(wire.certificateIntentId===chosen&&wire.networkId===requested.networkId&&(!Object.hasOwn(wire,'expectedActorId')||wire.expectedActorId===requested.actorId));
  const binding={...requested,wireDigest:certificateWireDigest(requested.command,wire)};
  if(row){const original=readIntentBinding(row);conflict(same(original,binding));conflict(codec.matchesIntentRequest(row.envelope,original,input.body));return Object.freeze({handle:chosen});}
  const envelope=codec.sealIntent(input.body,binding);
  await tx.query('INSERT INTO epilaniya_certificate_intents(network_id,operation_key,handle,actor_id,command,binding,envelope) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)',[requested.networkId,requested.operationKey,chosen,requested.actorId,requested.command,json(binding),JSON.stringify(envelope)]);
  return Object.freeze({handle:chosen});
});

export const loadCertificateIntent=safe(async(tx,codec,input)=>{
  try{
    closed(input,['handle','binding']);transaction(tx,true);const binding=intentBinding(input.binding,true);
    requireInput(handle(input.handle)&&binding.networkId===tx.networkId&&binding.actorId===tx.actorId);
    const row=(await tx.query(`SELECT ${intentColumns} FROM epilaniya_certificate_intents WHERE network_id=$1 AND handle=$2`,[tx.networkId,input.handle])).rows[0];
    if(!row)throw new CertificatePrivateUnavailable();const original=readIntentBinding(row);
    if(!same(original,binding))throw new CertificatePrivateUnavailable();return codec.openIntent(row.envelope,original);
  }catch{throw new CertificatePrivateUnavailable();}
});
