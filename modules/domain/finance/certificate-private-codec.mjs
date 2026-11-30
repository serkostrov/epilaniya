import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const FORMAT='epilaniya.certificate.private',VERSION=1,MAX_BYTES=65536;
const versionId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const nativeId=v=>typeof v==='string'&&/^[1-9][0-9]*$/.test(v)&&BigInt(v)<=9223372036854775807n;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const command=v=>typeof v==='string'&&/^WF-[0-9]{2}$/.test(v);

export class CertificatePrivateUnavailable extends Error {
  constructor(){super('Certificate private data unavailable');this.name='CertificatePrivateUnavailable';this.code='CERTIFICATE_PRIVATE_UNAVAILABLE';this.status=503;this.recoverable=true;}
  toJSON(){return{code:this.code,status:this.status,recoverable:this.recoverable};}
}
const need=condition=>{if(!condition)throw new CertificatePrivateUnavailable();};
const safe=fn=>(...args)=>{try{return fn(...args);}catch{throw new CertificatePrivateUnavailable();}};
function dataObject(value){
  need(value!==null&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype);
  const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(descriptors);
  need(keys.every(k=>typeof k==='string'&&!['__proto__','constructor','prototype'].includes(k)&&Object.hasOwn(descriptors[k],'value')&&descriptors[k].enumerable));
  return keys;
}
function closed(value,keys){const found=dataObject(value);need(found.length===keys.length&&keys.every(k=>Object.hasOwn(value,k)));return value;}
function text(value,max){need(typeof value==='string'&&Buffer.byteLength(value)>0&&Buffer.byteLength(value)<=max&&Buffer.from(value,'utf8').toString('utf8')===value);return value;}
// Canonical JSON, including every body/target/revision field. No getters, custom
// prototypes, undefined, sparse arrays, lossy numbers, cycles or Unicode repair.
function canonical(value){
  let count=0;const path=new Set();
  function visit(v,depth){
    need(++count<=10000&&depth<=16);
    if(v===null||typeof v==='boolean')return v;
    if(typeof v==='string'){if(v!=='')text(v,MAX_BYTES);return v;}
    if(typeof v==='number'){need(Number.isSafeInteger(v)&&!Object.is(v,-0));return v;}
    need(typeof v==='object'&&!path.has(v));path.add(v);
    let result;
    if(Array.isArray(v)){
      need(Object.getPrototypeOf(v)===Array.prototype&&v.length<=1000);
      const descriptors=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(descriptors);
      need(keys.length===v.length+1&&keys.every(k=>typeof k==='string'&&(k==='length'||/^(0|[1-9][0-9]*)$/.test(k))&&Object.hasOwn(descriptors[k],'value')));
      result=[];for(let i=0;i<v.length;i++){need(Object.hasOwn(v,i));result.push(visit(v[i],depth+1));}
    }else{
      result=Object.fromEntries(dataObject(v).sort().map(k=>{text(k,1024);return[k,visit(v[k],depth+1)];}));
    }
    path.delete(v);return result;
  }
  const encoded=Buffer.from(JSON.stringify(visit(value,0)),'utf8');need(encoded.length<=MAX_BYTES);return encoded;
}
function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
function context(kind,value){
  if(kind==='identity'){
    closed(value,['networkId','productId','originalIdentity']);need(nativeId(value.networkId)&&nativeId(value.productId));
    const identity=value.originalIdentity;dataObject(identity);
    if(identity.kind==='source'){
      closed(identity,['kind','sourceSystem','sourceTenant','sourceInstanceID']);need(identity.sourceSystem==='yclients'&&nativeId(identity.sourceTenant)&&nativeId(identity.sourceInstanceID));
    }else{closed(identity,['kind','issuanceOperationId']);need(identity.kind==='issued'&&nativeId(identity.issuanceOperationId));}
  }else{
    closed(value,['networkId','actorId','command','operationKey','target','wireDigest']);
    need(nativeId(value.networkId)&&nativeId(value.actorId)&&command(value.command)&&hex(value.wireDigest));
    text(value.operationKey,200);need(value.operationKey.length>=8);need(dataObject(value.target).length>0);
  }
  return JSON.parse(canonical(value));
}
function decode64(value,bytes=null){
  need(typeof value==='string'&&value.length>0&&value.length<=90000&&/^[A-Za-z0-9_-]+$/.test(value));
  const decoded=Buffer.from(value,'base64url');need(decoded.toString('base64url')===value&&(bytes===null?decoded.length<=MAX_BYTES:decoded.length===bytes));return decoded;
}
function header(envelope,kind){
  const keys=['format','version','kind','keyVersion','nonce','ciphertext','tag'];
  if(kind==='intent')keys.push('requestKeyVersion','requestDigest');
  closed(envelope,keys);need(envelope.format===FORMAT&&envelope.version===VERSION&&envelope.kind===kind&&versionId(envelope.keyVersion));
  decode64(envelope.nonce,12);decode64(envelope.tag,16);decode64(envelope.ciphertext);
  if(kind==='intent')need(versionId(envelope.requestKeyVersion)&&hex(envelope.requestDigest));
  return{format:FORMAT,version:VERSION,kind,keyVersion:envelope.keyVersion,...(kind==='intent'?{requestKeyVersion:envelope.requestKeyVersion,requestDigest:envelope.requestDigest}:{})};
}
const bytesEqual=(a,b)=>a.length===b.length&&timingSafeEqual(a,b);
const token=safe(()=>randomBytes(24).toString('base64url'));
export const newCertificateOpaqueHandle=token;
export const newCertificateBearerCode=token;
export const certificateWireDigest=safe((code,request)=>{need(command(code));dataObject(request);return createHash('sha256').update(canonical({code,request})).digest('hex');});

// Trusted injected keyring only. No environment/file/DB access or key generation.
// Retained old versions are required for replay; lookup version is ALWAYS explicit.
export const createCertificatePrivateCodec=safe(keyring=>{
  closed(keyring,['encryption','lookup','requestHmac']);const rings={};const purposes=new Map();
  for(const purpose of ['encryption','lookup','requestHmac']){
    const family=keyring[purpose];closed(family,purpose==='lookup'?['keys']:['currentVersion','keys']);
    const versions=dataObject(family.keys);need(versions.length>0&&versions.length<=100);
    const keys=new Map();for(const v of versions){
      const raw=family.keys[v];need(versionId(v)&&Buffer.isBuffer(raw)&&raw.length===32);
      for(const [other,prior]of purposes)if(other!==purpose)need(!prior.some(key=>bytesEqual(key,raw)));
      keys.set(v,Buffer.from(raw));
    }
    purposes.set(purpose,[...keys.values()]);
    if(purpose!=='lookup')need(versionId(family.currentVersion)&&keys.has(family.currentVersion));
    rings[purpose]={keys,currentVersion:family.currentVersion};
  }
  const key=(purpose,version)=>{need(versionId(version)&&rings[purpose].keys.has(version));return rings[purpose].keys.get(version);};
  function hmac(purpose,version,payload){const secret=key(purpose,version),encoded=canonical(payload);try{return createHmac('sha256',secret).update(encoded).digest('hex');}finally{encoded.fill(0);}}
  function requestDigest(body,ctx,version){dataObject(body);return hmac('requestHmac',version,{format:FORMAT,version:VERSION,purpose:'request',keyVersion:version,context:ctx,body});}
  function seal(kind,payload,ctx,extra={}){
    const base={format:FORMAT,version:VERSION,kind,keyVersion:rings.encryption.currentVersion,...extra};
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key('encryption',base.keyVersion),iv,{authTagLength:16});
    cipher.setAAD(canonical({header:base,context:ctx}));const plain=canonical(payload);
    try{const encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);return Object.freeze({...base,nonce:iv.toString('base64url'),ciphertext:encrypted.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')});}
    finally{plain.fill(0);}
  }
  function open(kind,envelope,ctx){
    const base=header(envelope,kind),decipher=createDecipheriv('aes-256-gcm',key('encryption',base.keyVersion),decode64(envelope.nonce,12),{authTagLength:16});
    decipher.setAAD(canonical({header:base,context:ctx}));decipher.setAuthTag(decode64(envelope.tag,16));
    // No update plaintext is exposed before authenticated final succeeds.
    let partial,tail,plain;
    try{
      partial=decipher.update(decode64(envelope.ciphertext));tail=decipher.final();plain=Buffer.concat([partial,tail]);
      const decoded=JSON.parse(plain.toString('utf8'));need(bytesEqual(canonical(decoded),plain));return decoded;
    }finally{partial?.fill(0);tail?.fill(0);plain?.fill(0);}
  }
  function readIntent(envelope,binding){
    const ctx=context('intent',binding),body=open('intent',envelope,ctx);dataObject(body);
    const actual=requestDigest(body,ctx,envelope.requestKeyVersion);
    need(bytesEqual(Buffer.from(actual,'hex'),Buffer.from(envelope.requestDigest,'hex')));return{ctx,body};
  }
  return Object.freeze({
    sealIdentity:safe((code,binding)=>{text(code,4096);return seal('identity',{code},context('identity',binding));}),
    openIdentity:safe((envelope,binding)=>{const payload=open('identity',envelope,context('identity',binding));closed(payload,['code']);return text(payload.code,4096);}),
    lookupCode:safe((code,binding)=>{
      closed(binding,['networkId','keyVersion']);need(nativeId(binding.networkId));text(code,4096);
      return Object.freeze({keyVersion:binding.keyVersion,digest:hmac('lookup',binding.keyVersion,{format:FORMAT,version:VERSION,purpose:'lookup',keyVersion:binding.keyVersion,networkId:binding.networkId,code})});
    }),
    sealIntent:safe((body,binding)=>{const ctx=context('intent',binding),version=rings.requestHmac.currentVersion;return seal('intent',body,ctx,{requestKeyVersion:version,requestDigest:requestDigest(body,ctx,version)});}),
    openIntent:safe((envelope,binding)=>freeze(readIntent(envelope,binding).body)),
    matchesIntentRequest:safe((envelope,binding,candidate)=>{
      const {ctx}=readIntent(envelope,binding),digest=requestDigest(candidate,ctx,envelope.requestKeyVersion);
      return bytesEqual(Buffer.from(digest,'hex'),Buffer.from(envelope.requestDigest,'hex'));
    }),
  });
});
