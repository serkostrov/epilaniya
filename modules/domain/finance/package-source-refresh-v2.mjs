import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';

export const PACKAGE_REFRESH_V2_FIELD='externalPackageBalanceV2';
export const PACKAGE_REFRESH_V2_PROFILE='yclients-package-balance-refresh-v2';
const fail=ok=>requireThat(ok,'PACKAGE_SOURCE_REFRESH_V2_INVALID','Повторная сверка абонемента требует проверки',409);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const stable=v=>Array.isArray(v)?v.map(stable):object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
export const packageRefreshDigest=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const same=(a,b)=>packageRefreshDigest(a)===packageRefreshDigest(b);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
const ids=v=>Array.isArray(v)&&v.length<=10000&&v.every(id)&&new Set(v).size===v.length;
const instant=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const retired=r=>!r||r._retired||r.deleted||r.archived||['deleted_at','deletedAt','_deletedAt','archived_at','archivedAt','_archivedAt'].some(k=>r[k]!=null);
const absent=(r,keys)=>keys.every(k=>r[k]==null);
const exact=(v,keys)=>fail(object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k)));
export function packageRefreshQuantity(v){fail(typeof v==='string'&&/^(?:0|[1-9][0-9]{0,3})\.[0-9]{4}$/.test(v));const[a,b]=v.split('.');return BigInt(a)*10000n+BigInt(b);}
export const packageRefreshFixed=v=>{fail(v>=0n&&v<=99999999n);return `${v/10000n}.${String(v%10000n).padStart(4,'0')}`;};
const q=packageRefreshQuantity;
const rawQ=v=>{fail(typeof v==='string'&&/^(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,4})?$/.test(v));const[a,b='']=v.split('.');return BigInt(a)*10000n+BigInt(b.padEnd(4,'0'));};
const EVENT_KEYS=['sequence','previousHash','eventHash','sourceTenant','sourceInstanceId','sourceKey','productId','unitId','snapshotId','clientId','sourcePoolKey','sourcePreviousQuantity','sourceRemainingQuantity','occurredAt','evidenceSHA256','sourceRowSHA256','sourceTransactionIds','localMovementIds','localHistorySHA256','localNetQuantity','overlapDisposition','overlapProofSHA256','overlapClaims','remainingBeforeQuantity','remainingAfterQuantity','issuedQuantity','quantity','movementId','importRunId','operationId'];
export function packageRefreshEventDigest(event){const{eventHash,...body}=event;return packageRefreshDigest(body);}
export function packageRefreshRootDigest(product,unit,source){
 return packageRefreshDigest({profile:PACKAGE_REFRESH_V2_PROFILE,networkId:product.network_id,productId:product.recordID,unitId:unit.recordID,source:source,opening:product.configuration_snapshot_json?.sourceOpening,rules:product.configuration_snapshot_json?.rules,v1:product.configuration_snapshot_json?.externalPackageBalanceV1??null,sourcePoolKey:unit.source_pool_key});
}
export function packageRefreshRunIds(product){
 const c=product.configuration_snapshot_json??{};
 if(Object.hasOwn(c,PACKAGE_REFRESH_V2_FIELD))fail(object(c[PACKAGE_REFRESH_V2_FIELD])&&Array.isArray(c[PACKAGE_REFRESH_V2_FIELD].events));
 return [...new Set([c.externalPackageBalanceV1?.importRunId,...(c[PACKAGE_REFRESH_V2_FIELD]?.events??[]).map(e=>e.importRunId)].filter(Boolean))];
}
export function isPackageExternalMovement(product,movementId){
 const c=product.configuration_snapshot_json??{};
 return c.externalPackageBalanceV1?.movementId===movementId||!!c[PACKAGE_REFRESH_V2_FIELD]?.events?.some(e=>e.movementId===movementId);
}

/** A source-correlated local use cannot be restored through ordinary WF-10.
 * Existing restored history remains readable; source reversals need a separate path. */
export function isPackageSourceProtectedMovement(product,movementId){
 if(isPackageExternalMovement(product,movementId))return true;
 const c=product.configuration_snapshot_json??{},v1=c.externalPackageBalanceV1;
 if(v1&&q(v1.overlapQuantity)>0n&&v1.localMovementIds.includes(movementId))return true;
 return !!c[PACKAGE_REFRESH_V2_FIELD]?.events?.some(e=>e.overlapClaims.some(claim=>claim.localMovementId===movementId));
}

/** V1 is evaluated on a reversible projection; no stored fact is changed. */
export function collectPackageRefreshV2(data,collectV1,{records,localNet,historyDigest}){
 const products=records(data,'client_products');
 const marked=products.filter(p=>Object.hasOwn(p.configuration_snapshot_json??{},PACKAGE_REFRESH_V2_FIELD));
 if(!marked.length)return collectV1(data);
 const units=records(data,'client_product_units'),sources=records(data,'source_package_snapshots'),moves=records(data,'product_movements'),runs=records(data,'import_runs');
 const byMove=new Map(moves.map(m=>[m.recordID,m]));
 const removals=new Set(),consumedByUnit=new Map(),allTransactions=new Set(),matchedLocal=new Set(),events=[];
 for(const p of products){const v1=p.configuration_snapshot_json?.externalPackageBalanceV1;for(const t of v1?.sourceTransactionIds??[]){fail(!allTransactions.has(t));allTransactions.add(t);}}
 for(const p of marked){
  const chain=p.configuration_snapshot_json[PACKAGE_REFRESH_V2_FIELD];exact(chain,['version','profile','rootDigest','events']);
  fail(chain.version===2&&chain.profile===PACKAGE_REFRESH_V2_PROFILE&&hash(chain.rootDigest)&&Array.isArray(chain.events)&&chain.events.length>0&&chain.events.length<=1000);
  fail(!retired(p)&&id(p.network_id)&&id(p.client_id)&&id(p.branch_id)&&id(p.operation_id)&&p.kind==='package'&&p.configuration_snapshot_json.origin==='yclients_opening_v1'&&p.configuration_snapshot_json.sourceOpening?.financialBasis==='unresolved'&&absent(p,['sale_item_id','certificate_source_snapshot_id']));
  const pu=units.filter(u=>u.client_product_id===p.recordID);fail(pu.length===1);const u=pu[0],s=sources.find(s=>s.recordID===p.source_snapshot_id),v1=p.configuration_snapshot_json.externalPackageBalanceV1;
  fail(!retired(u)&&!retired(s)&&u.network_id===p.network_id&&s.network_id===p.network_id&&s.client_id===p.client_id&&s.branch_id===p.branch_id&&s.source_system==='yclients'&&s.source_tenant==='624783'&&s.source_key===`yclients:624783:package:${s.source_instance_id}`&&s.link_status==='matched'&&u.unit_kind==='procedure'&&absent(u,['issued_minor','remaining_minor','allocated_revenue_minor']));
  fail(sources.filter(x=>x.network_id===p.network_id&&(x.source_key===s.source_key||x.source_tenant===s.source_tenant&&x.source_instance_id===s.source_instance_id)).length===1&&products.filter(x=>x.source_snapshot_id===s.recordID).length===1);
  fail(s.operation_id===p.operation_id&&instant(s.captured_at)&&p.issued_at===s.captured_at&&p.configuration_snapshot_json.sourceOpening.sourceKey===s.source_key&&p.configuration_snapshot_json.sourceOpening.asOf===s.captured_at);
  if(v1&&q(v1.overlapQuantity)>0n)for(const id of v1.localMovementIds)matchedLocal.add(id);
  fail(chain.rootDigest===packageRefreshRootDigest(p,u,s)&&Array.isArray(s.balance_json)&&s.balance_json.length===1&&s.balance_json[0].poolKey===u.source_pool_key);
  let sourcePrevious=v1?q(v1.sourceRemainingQuantity):rawQ(s.balance_json[0].opening_quantity);
  let previousRemaining=v1?q(v1.remainingAfterQuantity):sourcePrevious,previousLocal=v1?q(v1.localNetQuantity):0n;
  const issued=v1?q(v1.issuedAfterQuantity):sourcePrevious;
  let previousHash=chain.rootDigest,previousTime=v1?.occurredAt??s.captured_at,previousLocalIds=new Set(v1?.localMovementIds??[]),total=0n;
  const futureIds=new Set(chain.events.map(e=>e.movementId).filter(Boolean));
  fail(futureIds.size===chain.events.filter(e=>e.movementId!==null).length);
  const history=moves.filter(m=>m.unit_id===u.recordID);fail(history.every(m=>['issue','consume','restore','expire','cancel'].includes(m.kind)));const ordinary=history.filter(m=>['consume','restore'].includes(m.kind)&&m.recordID!==v1?.movementId&&!futureIds.has(m.recordID));
  const allLocalNet=localNet(ordinary,p.network_id,u.recordID,byMove,v1?.movementId);
  if(!v1){const original=history.filter(m=>m.kind==='issue');fail(original.length===1&&!retired(original[0])&&original[0].network_id===p.network_id&&original[0].operation_id===p.operation_id&&original[0].occurred_at===s.captured_at&&rawQ(original[0].quantity)===issued&&absent(original[0],['amount_minor','reverses_id','certificate_allocation_id','service_delivery_id','visit_item_id']));const openingRun=runs.find(r=>r.recordID===s.import_run_id);fail(!retired(openingRun)&&openingRun.network_id===p.network_id&&openingRun.source_system==='yclients'&&openingRun.mode==='apply'&&openingRun.state==='succeeded');}
  for(const [index,e]of chain.events.entries()){
   exact(e,EVENT_KEYS);fail(e.sequence===index+1&&e.previousHash===previousHash&&e.eventHash===packageRefreshEventDigest(e)&&hash(e.eventHash));
   fail(e.sourceTenant==='624783'&&e.sourceInstanceId===s.source_instance_id&&e.sourceKey===s.source_key&&e.productId===p.recordID&&e.unitId===u.recordID&&e.snapshotId===s.recordID&&e.clientId===p.client_id&&e.sourcePoolKey===u.source_pool_key);
   fail(id(e.importRunId)&&id(e.operationId)&&instant(e.occurredAt)&&Date.parse(e.occurredAt)>Date.parse(previousTime)&&hash(e.evidenceSHA256)&&hash(e.sourceRowSHA256)&&ids(e.sourceTransactionIds)&&ids(e.localMovementIds)&&hash(e.localHistorySHA256));
   for(const t of e.sourceTransactionIds){fail(!allTransactions.has(t));allTransactions.add(t);}
   const local=e.localMovementIds.map(id=>ordinary.find(m=>m.recordID===id));fail(local.every(Boolean)&&[...previousLocalIds].every(id=>e.localMovementIds.includes(id))&&historyDigest(local)===e.localHistorySHA256);
   fail(local.every(m=>Date.parse(m.occurred_at)<=Date.parse(e.occurredAt)));
   const net=localNet(local,p.network_id,u.recordID,byMove,v1?.movementId);fail(net===q(e.localNetQuantity));
   fail(q(e.sourcePreviousQuantity)===sourcePrevious&&q(e.sourceRemainingQuantity)<=sourcePrevious&&q(e.issuedQuantity)===issued);
   const before=previousRemaining-(net-previousLocal);fail(before>=0n&&before===q(e.remainingBeforeQuantity));
   fail(Array.isArray(e.overlapClaims)&&e.overlapClaims.length<=10000&&['none','independent','matched'].includes(e.overlapDisposition));
   let overlap=0n;const claimedTransactions=new Set();
   for(const claim of e.overlapClaims){exact(claim,['sourceTransactionId','localMovementId','quantity']);const m=local.find(m=>m.recordID===claim.localMovementId);
    fail(!claimedTransactions.has(claim.sourceTransactionId)&&e.sourceTransactionIds.includes(claim.sourceTransactionId)&&m?.kind==='consume'&&!matchedLocal.has(m.recordID)&&q(claim.quantity)>0n&&q(claim.quantity)===rawQ(m.quantity)&&!local.some(r=>r.reverses_id===m.recordID));
    claimedTransactions.add(claim.sourceTransactionId);matchedLocal.add(m.recordID);overlap+=q(claim.quantity);
   }
   const sourceDecrease=sourcePrevious-q(e.sourceRemainingQuantity);
   if(e.overlapDisposition==='none')fail(e.overlapClaims.length===0&&(net===0n||sourceDecrease===0n)&&e.overlapProofSHA256===null);
   else fail(hash(e.overlapProofSHA256)&&(e.overlapDisposition==='matched'?e.overlapClaims.length>0:e.overlapClaims.length===0));
   fail(overlap<=sourceDecrease);const amount=sourceDecrease-overlap;
   fail(amount===q(e.quantity)&&amount<=before&&q(e.remainingAfterQuantity)===before-amount);
   if(amount===0n)fail(e.movementId===null);else{
    fail(id(e.movementId)&&!removals.has(e.movementId));const m=byMove.get(e.movementId);
    fail(!retired(m)&&m.network_id===p.network_id&&m.unit_id===u.recordID&&m.kind==='consume'&&rawQ(m.quantity)===amount&&m.occurred_at===e.occurredAt&&m.operation_id===e.operationId&&absent(m,['amount_minor','certificate_allocation_id','service_delivery_id','visit_item_id','refund_item_id','reverses_id']));
    fail(!moves.some(m=>m.reverses_id===e.movementId));removals.add(e.movementId);
   }
   const run=runs.find(r=>r.recordID===e.importRunId);fail(!retired(run)&&run.network_id===p.network_id&&run.source_system==='yclients'&&run.mapping_version===PACKAGE_REFRESH_V2_PROFILE&&run.mode==='apply'&&run.state==='succeeded'&&id(run.approved_by)&&typeof run.backup_reference==='string'&&run.backup_reference.trim()&&ids(run.source_files)&&run.source_files.length>0&&object(run.source_checksums_json)&&run.source_files.every(id=>hash(run.source_checksums_json[id]))&&Object.values(run.source_checksums_json).includes(e.evidenceSHA256));
   const proofs=run.counts_json?.packageBalanceRefreshV2?.events;fail(Array.isArray(proofs));const matching=proofs.filter(x=>x.eventHash===e.eventHash||x.productId===p.recordID&&x.unitId===u.recordID);fail(matching.length===1&&same(matching[0],e));
   events.push({product:p,unit:u,marker:e,source:s,run});total+=amount;
   sourcePrevious=q(e.sourceRemainingQuantity);previousRemaining=q(e.remainingAfterQuantity);previousLocal=net;previousHash=e.eventHash;previousTime=e.occurredAt;previousLocalIds=new Set(e.localMovementIds);
  }
  const closed=history.filter(m=>['expire','cancel'].includes(m.kind)).reduce((a,m)=>{fail(!retired(m)&&m.network_id===p.network_id&&id(m.operation_id)&&instant(m.occurred_at)&&Date.parse(m.occurred_at)>=Date.parse(previousTime)&&absent(m,['amount_minor','reverses_id','certificate_allocation_id']));return a+rawQ(m.quantity);},0n);
  const live=previousRemaining-(allLocalNet-previousLocal)-closed;
  fail(live>=0n&&live<=issued&&rawQ(u.remaining_quantity)===live&&rawQ(u.issued_quantity)===issued);
  consumedByUnit.set(u.recordID,total);
 }
 const legacyData={...data};for(const partitionName of [null,'package_dependencies']){
  const source=partitionName?data[partitionName]:data;if(!source)continue;const view={...source};
  view.product_movements=(source.product_movements??[]).filter(m=>!removals.has(m.recordID));
  view.client_product_units=(source.client_product_units??[]).map(u=>consumedByUnit.has(u.recordID)?{...u,remaining_quantity:packageRefreshFixed(rawQ(u.remaining_quantity)+consumedByUnit.get(u.recordID))}:u);
  if(partitionName)legacyData[partitionName]=view;else Object.assign(legacyData,view);
 }
 const result=collectV1(legacyData);
 for(const [id,fact]of result)result.set(id,{...fact,product:products.find(p=>p.recordID===fact.product.recordID),unit:units.find(u=>u.recordID===fact.unit.recordID)});
 for(const fact of events)if(fact.marker.movementId){fail(!result.has(fact.marker.movementId));result.set(fact.marker.movementId,fact);}
 return result;
}
