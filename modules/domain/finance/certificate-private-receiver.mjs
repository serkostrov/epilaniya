import fs from 'node:fs';
import {createCertificatePrivateCodec,certificateWireDigest,CertificatePrivateUnavailable,newCertificateBearerCode} from './certificate-private-codec.mjs';
import {findCertificateIdentity,prepareCertificateIntent,loadCertificateIntent,putCertificateIdentity} from './certificate-private-storage.mjs';
import {certificateSpendContext,lockCertificateClients} from './certificate-settlement.mjs';
import {requireThat} from '../errors.mjs';
import {authorizeCommand,authorizeReplay,requireRecord,requireBranch} from '../access/auth.mjs';
import {snapshotCertificateRules} from './certificate-rules.mjs';
import {positive} from '../math.mjs';
import {digest} from '../store.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../contracts.mjs';

export function loadCertificateKeyring(file){
 try{
  if(!file)throw 0;const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw 0;
  const raw=JSON.parse(fs.readFileSync(file,'utf8'));if(Object.keys(raw).sort().join(',')!=='encryption,lookup,lookupKeyVersion,requestHmac')throw 0;
  const convert=group=>({...group,keys:Object.fromEntries(Object.entries(group.keys).map(([v,key])=>{if(typeof key!=='string'||! /^[a-f0-9]{64}$/.test(key))throw 0;return[v,Buffer.from(key,'hex')];}))});
  return{codec:createCertificatePrivateCodec({encryption:convert(raw.encryption),lookup:convert(raw.lookup),requestHmac:convert(raw.requestHmac)}),lookupKeyVersion:raw.lookupKeyVersion};
 }catch{throw new CertificatePrivateUnavailable();}
}
const closed=(o,keys)=>requireThat(o&&Object.getPrototypeOf(o)===Object.prototype&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k))&&Reflect.ownKeys(o).length===keys.length&&Object.values(Object.getOwnPropertyDescriptors(o)).every(d=>Object.hasOwn(d,'value')),'CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
export function rejectRawCertificateWire(request){
 const walk=o=>{if(!o||typeof o!=='object')return;for(const[k,v]of Object.entries(o)){requireThat(!['certificateCode','privateBody','sourceProof','rawCode','sourceUICode','exportCode'].includes(k),'CERTIFICATE_PRIVATE_INPUT_FORBIDDEN','Приватные данные нельзя передавать в процесс',422);walk(v);}};walk(request);
 if(Array.isArray(request.items))for(const line of request.items)requireThat(line.kind!=='certificate'||!Object.hasOwn(line,'productCode'),'CERTIFICATE_PRIVATE_INPUT_FORBIDDEN','Номер выдаётся отдельным действием',422);
}
export function validateCertificateWire(command,request){
 const schema=WORKFLOW_INPUT_SCHEMAS[command];const keys=Object.keys(schema?.properties??{});requireThat(['WF-08','WF-09'].includes(command)&&request&&Object.getPrototypeOf(request)===Object.prototype&&Object.keys(request).every(k=>keys.includes(k)),'CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
 if(command==='WF-09')requireThat(request.mode==='certificate'&&!['cashAccountId','categoryId','amountMinor','allocations','payment'].some(k=>Object.hasOwn(request,k)),'CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
 if(command==='WF-08')requireThat(Array.isArray(request.items)&&request.items.length>0&&request.items.length<=100&&request.items.every(i=>['service','retail'].includes(i?.kind))&&typeof request.sellerId==='string','CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
 certificateWireDigest(command,request);rejectRawCertificateWire(request);
}
const originalBinding=(tx,command,key,request)=>({networkId:tx.networkId,actorId:tx.actorId,command,operationKey:key,target:request.certificateTarget,wireDigest:certificateWireDigest(command,request)});
export function validateCertificateLeg(leg,command,request){
 closed(leg,['kind','productId','unitId','clientId','branchId','amountMinor','expectedProductRevision','expectedUnitRevision','allocations']);
 const reject=ok=>requireThat(ok,'CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
 reject(leg.kind==='spend'&&leg.clientId===request.clientId&&leg.branchId===request.branchId&&['WF-08','WF-09'].includes(command));
 for(const k of ['productId','unitId','clientId','branchId'])reject(typeof leg[k]==='string'&&/^[1-9]\d*$/.test(leg[k])&&BigInt(leg[k])<=9223372036854775807n&&request.certificateTarget?.[k]===leg[k]);
 for(const k of ['expectedProductRevision','expectedUnitRevision'])reject(Number.isSafeInteger(leg[k])&&leg[k]>=0&&request.certificateTarget?.[k]===leg[k]);
 const total=positive(leg.amountMinor);reject(typeof leg.amountMinor==='string'&&/^[1-9]\d*$/.test(leg.amountMinor)&&request.certificateTarget?.amountMinor===leg.amountMinor&&Array.isArray(leg.allocations)&&leg.allocations.length>0&&leg.allocations.length<=100);
 let sum=0n;const seen=new Set();
 for(const a of leg.allocations){
  closed(a,command==='WF-08'?['lineNumber','sequence','amountMinor']:['receivableId','amountMinor','expectedRevision']);
  reject(typeof a.amountMinor==='string'&&/^[1-9]\d*$/.test(a.amountMinor));sum+=positive(a.amountMinor);
  if(command==='WF-08'){
   for(const k of ['lineNumber','sequence'])reject(Number.isSafeInteger(a[k])&&a[k]>0);
   reject(a.lineNumber<=request.items.length&&a.sequence<=(request.installments?.length??1));
  }else reject(typeof a.receivableId==='string'&&/^[1-9]\d*$/.test(a.receivableId)&&Number.isSafeInteger(a.expectedRevision)&&a.expectedRevision>=0);
  const key=command==='WF-08'?`${a.lineNumber}:${a.sequence}`:a.receivableId;reject(!seen.has(key));seen.add(key);
 }
 reject(sum===total);
 if(command==='WF-09')reject(digest(request.certificateTarget.allocations)===digest(leg.allocations));
 return leg;
}
export async function receiveCertificateIntent(tx,actor,command,request,key,privateRuntime){
 rejectRawCertificateWire(request);if(!request.certificateIntentId)return;validateCertificateWire(command,request);
 requireThat(['WF-08','WF-09'].includes(command)&&!(command==='WF-09'&&request.mode!=='certificate'),'CERTIFICATE_COMMAND_INVALID','Недопустимый процесс сертификата',422);
 if(!privateRuntime)throw new CertificatePrivateUnavailable();
 const body=await loadCertificateIntent(tx,privateRuntime.codec,{handle:request.certificateIntentId,binding:originalBinding(tx,command,key,request)});
 closed(body,['code','leg']);validateCertificateLeg(body.leg,command,request);
 requireThat(body.leg.kind==='spend'&&body.leg.clientId===request.clientId&&body.leg.branchId===request.branchId,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 const identity=await findCertificateIdentity(tx,privateRuntime.codec,{code:body.code,networkId:tx.networkId,lookupKeyVersion:privateRuntime.lookupKeyVersion});
 requireThat(identity?.productId===body.leg.productId,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 tx.certificateIntent=structuredClone(body.leg);tx.certificateCommand=command;
}
export async function resolveCertificate(tx,actor,input,privateRuntime){
 try{
  closed(input,['networkId','command','code','clientId','branchId']);requireThat(input.networkId===tx.networkId&&['WF-08','WF-09'].includes(input.command),'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);authorizeCommand(actor,input.command);
  if(!privateRuntime)throw new CertificatePrivateUnavailable();
  const ref=await findCertificateIdentity(tx,privateRuntime.codec,{code:input.code,networkId:tx.networkId,lookupKeyVersion:privateRuntime.lookupKeyVersion});if(!ref)throw 0;
  const units=await tx.list('client_product_units',{where:{client_product_id:ref.productId},limit:2});if(units.length!==1)throw 0;
  tx.certificateRuntime=privateRuntime;const c=await certificateSpendContext(tx,actor,{productId:ref.productId,unitId:units[0].recordID,clientId:input.clientId,branchId:input.branchId},{lock:false});
  return{productId:c.product.recordID,unitId:c.unit.recordID,productRevision:c.product.revision,unitRevision:c.unit.revision,mode:c.rules.mode,remainingMinor:c.unit.remaining_minor,label:c.product.name_snapshot};
 }catch(error){if(error instanceof CertificatePrivateUnavailable)throw error;requireThat(false,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);}
}
export async function prepareCertificateCommand(tx,actor,input,privateRuntime){
 closed(input,['command','operationKey','request','code','leg']);authorizeCommand(actor,input.command);rejectRawCertificateWire(input.request);
 requireThat(['WF-08','WF-09'].includes(input.command)&&!input.request.certificateIntentId&&input.request.networkId===tx.networkId,'CERTIFICATE_REQUEST_INVALID','Некорректный запрос сертификата',422);
 validateCertificateWire(input.command,input.request);validateCertificateLeg(input.leg,input.command,input.request);await authorizeReplay(tx,actor,{module:'clients',recordID:input.request.clientId});await authorizeReplay(tx,actor,input.request);if(!privateRuntime)throw new CertificatePrivateUnavailable();
 const identity=await findCertificateIdentity(tx,privateRuntime.codec,{code:input.code,networkId:tx.networkId,lookupKeyVersion:privateRuntime.lookupKeyVersion});
 requireThat(identity?.productId===input.leg.productId,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 tx.certificateRuntime=privateRuntime;const prior=(await tx.query('SELECT handle FROM epilaniya_certificate_intents WHERE network_id=$1 AND operation_key=$2',[tx.networkId,input.operationKey])).rows[0];await certificateSpendContext(tx,actor,input.leg,{spendable:!prior});
 const {handle}=await prepareCertificateIntent(tx,privateRuntime.codec,{body:{code:input.code,leg:input.leg},binding:{networkId:tx.networkId,actorId:tx.actorId,command:input.command,operationKey:input.operationKey,target:input.request.certificateTarget},wireRequestForHandle:handle=>({...input.request,certificateIntentId:handle})});
 return{certificateIntentId:handle};
}
// Same immutable intent only. Fresh scopes are checked without re-spending or
// requiring the balance/revision that this original operation already changed.
export async function certificateReplayScope(tx,actor,command,request,privateRuntime){
 requireThat(request.networkId===tx.networkId&&['WF-08','WF-09'].includes(command),'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 await authorizeReplay(tx,actor,{module:'clients',recordID:request.clientId});
 const t=request.certificateTarget;requireThat(t&&t.clientId===request.clientId&&t.branchId===request.branchId,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 tx.certificateRuntime=privateRuntime;await certificateSpendContext(tx,actor,t,{lock:false,spendable:false});
 if(request.visitId||t.visitId){const v=await tx.get('visits',request.visitId??t.visitId);requireRecord(actor,v);requireThat(v.client_id===request.clientId&&v.branch_id===request.branchId&&(!t.visitId||t.visitId===v.recordID),'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);}
 if(command==='WF-09'){
  requireThat(request.mode==='certificate'&&Array.isArray(t.allocations)&&t.allocations.length>0,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
  for(const a of t.allocations){const d=await tx.get('receivables',a.receivableId),i=await tx.get('sale_items',d.sale_item_id),sale=await tx.get('sales',i.sale_id);requireRecord(actor,d);requireRecord(actor,sale);requireThat(d.client_id===request.clientId&&d.origin_branch_id===request.branchId&&sale.client_id===request.clientId&&sale.branch_id===request.branchId&&(!request.saleId||sale.recordID===request.saleId),'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);}
 }
}
export async function recoverCertificatePreparation(tx,actor,input,privateRuntime){
 try{
  closed(input,['command','operationKey','request']);authorizeCommand(actor,input.command);rejectRawCertificateWire(input.request);
  requireThat(!Object.hasOwn(input.request,'certificateIntentId')&&typeof input.operationKey==='string'&&input.operationKey.length>=8&&input.operationKey.length<=200,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
  if(!privateRuntime)throw new CertificatePrivateUnavailable();
  await tx.lock(`certificate-intent:${tx.networkId}:${input.operationKey}`);
  const row=(await tx.query('SELECT handle FROM epilaniya_certificate_intents WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4',[tx.networkId,input.operationKey,tx.actorId,input.command])).rows[0];if(!row)throw 0;
  const wire={...input.request,certificateIntentId:row.handle};validateCertificateWire(input.command,wire);
  const body=await loadCertificateIntent(tx,privateRuntime.codec,{handle:row.handle,binding:originalBinding(tx,input.command,input.operationKey,wire)});
  closed(body,['code','leg']);validateCertificateLeg(body.leg,input.command,wire);
  await certificateReplayScope(tx,actor,input.command,wire,privateRuntime);
  const identity=await findCertificateIdentity(tx,privateRuntime.codec,{code:body.code,networkId:tx.networkId,lookupKeyVersion:privateRuntime.lookupKeyVersion});if(identity?.productId!==body.leg.productId)throw 0;
  return{certificateIntentId:row.handle};
 }catch{throw new CertificatePrivateUnavailable();}
}
export async function issuePrivateCertificate(tx,product,template,operationId,privateRuntime){
 if(!privateRuntime)throw new CertificatePrivateUnavailable();
 const raw=template.certificate_rules_json;
 const snapshot=snapshotCertificateRules(raw.rules,{trustedProofSHA256:raw.proofSHA256});
 const safe={rules:snapshot.rules,rulesDigest:snapshot.digest,rulesProofSHA256:raw.proofSHA256,originalBuyerClientId:product.client_id,basis:{state:'verified',nominalMinor:raw.rules.nominalMinor,considerationMinor:product.considerationMinor,openingUsedMinor:'0',originalRecognitionVerified:true,originalSaleItemId:product.sale_item_id,originalSellerId:product.sellerId,proofSHA256:snapshot.digest}};
 await putCertificateIdentity(tx,privateRuntime.codec,{code:newCertificateBearerCode(),lookupKeyVersion:privateRuntime.lookupKeyVersion,binding:{networkId:tx.networkId,productId:product.recordID,originalIdentity:{kind:'issued',issuanceOperationId:operationId}}});return safe;
}
export async function fulfillCertificate(tx,actor,{productId,operationId,branchId},privateRuntime){
 authorizeCommand(actor,'WF-08');requireBranch(actor,branchId);const product=await tx.get('client_products',productId),item=await tx.get('sale_items',product.sale_item_id),sale=await tx.get('sales',item.sale_id);requireRecord(actor,sale);
 requireThat(product.kind==='certificate'&&sale.operation_id===operationId&&sale.branch_id===branchId&&sale.state==='posted','CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 const receipt=(await tx.query('SELECT response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_id=$2 AND command=$3 AND status=200',[tx.networkId,operationId,'WF-08'])).rows[0];requireThat(receipt?.response?.ok===true,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен',409);
 if(!privateRuntime)throw new CertificatePrivateUnavailable();
 const row=(await tx.query('SELECT original_identity,envelope FROM epilaniya_certificate_identities WHERE network_id=$1 AND product_id=$2',[tx.networkId,productId])).rows[0];if(!row)throw new CertificatePrivateUnavailable();
 return{code:privateRuntime.codec.openIdentity(row.envelope,{networkId:tx.networkId,productId,originalIdentity:row.original_identity})};
}
export function certificatePublicProjection(value){
 if(Array.isArray(value))return value.map(certificatePublicProjection);
 if(!value||typeof value!=='object')return value;
 if(value.module==='certificate_source_snapshots')return{module:value.module,recordID:value.recordID};
 const certificate=value.kind==='certificate'||value.configuration_snapshot_json?.certificate;
 return Object.fromEntries(Object.entries(value).filter(([k])=>!['certificateCode','rawCode','sourceUICode','exportCode','privateBody','envelope','lookup_digest','codeSHA256','source_snapshot_json'].includes(k)&&!(certificate&&['code','configuration_snapshot_json'].includes(k))).map(([k,v])=>[k,certificatePublicProjection(v)]));
}
export async function prelockCertificateGraph(tx,request,command){
 const units=new Set(),products=new Set(),clients=new Set();
 if(tx.certificateIntent){products.add(tx.certificateIntent.productId);units.add(tx.certificateIntent.unitId);clients.add(tx.certificateIntent.clientId);}
 if(command==='WF-06')for(const item of await tx.list('visit_items',{where:{visit_id:request.visitId},limit:1000}))if(item.client_product_unit_id)units.add(item.client_product_unit_id);
 if(command==='WF-10')products.add(request.productId);
 if(command==='WF-11'){
  const sale=await tx.get('sales',request.saleId);clients.add(sale.client_id);
  const items=await tx.list('sale_items',{where:{sale_id:request.saleId},limit:100000});
  const requestedItems=new Set((request.items??[]).map(i=>i.saleItemId));
  for(const item of items)if(item.kind==='certificate'&&requestedItems.has(item.recordID))for(const product of await tx.list('client_products',{where:{sale_item_id:item.recordID},limit:2}))products.add(product.recordID);
  const dueIds=new Set();
  for(const item of items)for(const due of await tx.list('receivables',{where:{sale_item_id:item.recordID},limit:100000})){requireThat(due.client_id===sale.client_id,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен для этой операции',409);dueIds.add(due.recordID);}
  for(const line of request.items??[])for(const leg of line.refundLegs??[])if(leg.kind==='certificate'){
   const allocation=await tx.get('certificate_allocations',leg.allocationId),due=await tx.get('receivables',allocation.receivable_id),item=await tx.get('sale_items',due.sale_item_id);
   requireThat(!allocation.reverses_id&&item.sale_id===request.saleId&&item.recordID===line.saleItemId&&due.client_id===sale.client_id&&allocation.client_id===sale.client_id,'CERTIFICATE_UNAVAILABLE','Сертификат недоступен для этой операции',409);
   units.add(allocation.unit_id);dueIds.add(due.recordID);
  }
  for(const id of dueIds)for(const a of await tx.list('certificate_allocations',{where:{receivable_id:id},limit:100000}))units.add(a.unit_id);
 }
 for(const id of units){const u=await tx.get('client_product_units',id);if(u.unit_kind==='money')products.add(u.client_product_id);}
 if(!products.size)return false;
 for(const id of products){const p=await tx.get('client_products',id);clients.add(p.client_id);for(const u of await tx.list('client_product_units',{where:{client_product_id:id},limit:1000}))if(u.unit_kind==='money')units.add(u.recordID);}
 for(const u of units){for(const a of await tx.list('certificate_allocations',{where:{unit_id:u},limit:100000}))clients.add(a.client_id);}
 if(request.clientId)clients.add(request.clientId);
 if(request.visitId)clients.add((await tx.get('visits',request.visitId)).client_id);
 await lockCertificateClients(tx,[...clients]);
 const sorted=ids=>[...ids].sort((a,b)=>BigInt(a)<BigInt(b)?-1:1);
 let containsCertificate=false;
 for(const id of sorted(products)){const locked=await tx.get('client_products',id,{lock:true});containsCertificate ||= locked.kind==='certificate';}
 for(const id of sorted(units))await tx.get('client_product_units',id,{lock:true});
 return containsCertificate;
}
