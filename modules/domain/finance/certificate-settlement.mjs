import {verifyStoredCertificateOpening} from './certificate-source-receiver.mjs';
import {requireThat} from '../errors.mjs';
import {integer,positive,roundDivide} from '../math.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {verifyCertificateRulesSnapshot,certificateTimeEligibility,certificateRulesPermitTarget} from './certificate-rules.mjs';

const fail=(ok,code='CERTIFICATE_UNAVAILABLE')=>requireThat(ok,code,'Сертификат недоступен для этой операции',409);
export const signedCertificateAmount=rows=>rows.reduce((n,r)=>n+(r.reverses_id?-1n:1n)*positive(r.amount_minor),0n);
export function certificateReceivableState(r,{cancelled=integer(r.cancelled_minor??0),allocated=integer(r.allocated_minor??0),covered=integer(r.certificate_covered_minor??0),bonus=integer(r.bonus_covered_minor??0)}={}){
 const amount=positive(r.amount_minor),outstanding=amount-cancelled-allocated-covered-bonus;
 fail(cancelled>=0n&&allocated>=0n&&covered>=0n&&bonus>=0n&&outstanding>=0n,'RECEIVABLE_INVARIANT');
 return{cancelled_minor:String(cancelled),allocated_minor:String(allocated),certificate_covered_minor:String(covered),...(bonus!==0n||r.bonus_covered_minor!==undefined?{bonus_covered_minor:String(bonus)}:{}),outstanding_minor:String(outstanding),state:cancelled===amount?'cancelled':outstanding===0n?'settled':allocated+covered+bonus>0n?'partial':'open'};
}
export async function canonicalCertificateBuyer(tx,id){
 const seen=new Set();for(let n=0;n<32;n++){
  fail(typeof id==='string'&&/^[1-9]\d*$/.test(id)&&!seen.has(id));seen.add(id);
  const client=await tx.get('clients',id);fail(client.network_id===tx.networkId);
  if(!client.merged_into_id){fail(client.active);return client.recordID;}
  const aliases=await tx.list('external_ids',{where:{source_system:'epilaniya-merge',source_tenant:tx.networkId,entity_kind:'clients',external_id:id,target_module:'clients'},limit:2});
  const cases=await tx.list('duplicate_cases',{where:{state:'merged',canonical_client_id:client.merged_into_id},limit:1000});
  fail(aliases.length===1&&aliases[0].target_record_id===client.merged_into_id&&cases.some(c=>c.client_ids?.includes(id)));
  id=client.merged_into_id;
 }fail(false);
}
export async function lockCertificateClients(tx,ids){for(const id of [...new Set(ids)].sort((a,b)=>BigInt(a)<BigInt(b)?-1:1))await tx.lock(`client:${tx.networkId}:${id}`);}
export function certificateBasisAt(proof,used){
 fail(proof?.state==='verified'&&proof.originalRecognitionVerified===true&&/^[a-f0-9]{64}$/.test(proof.proofSHA256??''),'CERTIFICATE_BASIS_UNVERIFIED');
 const nominal=positive(proof.nominalMinor),consideration=integer(proof.considerationMinor),offset=integer(proof.openingUsedMinor??0);
 fail(consideration>=0n&&offset>=0n&&offset<=nominal&&used>=0n&&offset+used<=nominal,'CERTIFICATE_BASIS_UNVERIFIED');
 return roundDivide(consideration*(offset+used),nominal)-roundDivide(consideration*offset,nominal);
}
export async function certificateSpendContext(tx,actor,{productId,unitId,clientId,branchId,expectedProductRevision,expectedUnitRevision,targetAt}, {lock=true,spendable=true}={}){
 const observed=await tx.get('client_products',productId),target=await tx.get('clients',clientId);requireRecord(actor,target);requireBranch(actor,branchId);
 // All participating clients precede product/unit/receivable locks; WF06 uses
 // the same sorted prelock when a visit has a certificate-linked unit.
 if(lock)await lockCertificateClients(tx,[observed.client_id,clientId]);
 const product=await tx.get('client_products',productId,{lock}),unit=await tx.get('client_product_units',unitId,{lock});
 fail(product.client_id===observed.client_id&&product.kind==='certificate'&&product.network_id===tx.networkId&&unit.network_id===tx.networkId&&unit.client_product_id===product.recordID&&unit.unit_kind==='money');
 fail(!lock||!spendable||product.revision===expectedProductRevision&&unit.revision===expectedUnitRevision,'REVISION_CONFLICT');
 await verifyStoredCertificateOpening(tx,product,unit,{targetAt,canonicalBuyer:id=>canonicalCertificateBuyer(tx,id)});
 const snapshot=product.configuration_snapshot_json?.certificate;
 fail(snapshot&&product.code==null,'CERTIFICATE_RULES_UNVERIFIED');
 const {rules}=verifyCertificateRulesSnapshot(snapshot.rules,{expectedDigest:snapshot.rulesDigest,trustedProofSHA256:snapshot.rulesProofSHA256});
 if(rules.mode==='named')fail(await canonicalCertificateBuyer(tx,snapshot.originalBuyerClientId)===await canonicalCertificateBuyer(tx,clientId));
 if(spendable)fail(product.state==='active'&&integer(unit.remaining_minor)>0n);
 if(spendable)fail(certificateTimeEligibility(rules,{now:new Date().toISOString(),targetAt:targetAt??new Date().toISOString(),expiresAt:product.expires_at??null}).eligible);
 fail(rules.allowedBranchIds.includes(branchId));
 return{product,unit,rules,snapshot};
}
export async function settleCertificate(tx,actor,r,{guardPostingDate}={}){
 const leg=tx.certificateIntent;fail(leg&&leg.kind==='spend'&&leg.clientId===r.clientId&&leg.branchId===r.branchId,'CERTIFICATE_INTENT_REQUIRED');
 requireBranch(actor,leg.branchId);const at=r.occurredAt??new Date().toISOString();await guardPostingDate(tx,at,leg.branchId);
 const c=await certificateSpendContext(tx,actor,{...leg,targetAt:leg.targetAt??at}),total=positive(leg.amountMinor);
 fail(Array.isArray(leg.allocations)&&leg.allocations.length>0&&leg.allocations.length<=100&&new Set(leg.allocations.map(x=>x.receivableId)).size===leg.allocations.length);
 fail(leg.allocations.reduce((n,x)=>n+positive(x.amountMinor),0n)===total&&total<=integer(c.unit.remaining_minor),'CERTIFICATE_AMOUNT_EXCESS');
 const prepared=[];
 for(const requested of [...leg.allocations].sort((a,b)=>BigInt(a.receivableId)<BigInt(b.receivableId)?-1:1)){
  const due=await tx.get('receivables',requested.receivableId,{lock:true}),item=await tx.get('sale_items',due.sale_item_id),sale=await tx.get('sales',item.sale_id);requireRecord(actor,due);requireRecord(actor,sale);
  fail(due.revision===requested.expectedRevision,'REVISION_CONFLICT');
  fail(due.client_id===r.clientId&&due.origin_branch_id===leg.branchId&&sale.client_id===r.clientId&&sale.branch_id===leg.branchId&&sale.state==='posted'&&(!r.saleId||sale.recordID===r.saleId)&&certificateRulesPermitTarget(c.rules,{branchId:leg.branchId,targetKind:item.kind==='service'?'services':item.kind}));
  if(r.visitId)fail(sale.visit_id===r.visitId);
  if(sale.visit_id){const visit=await tx.get('visits',sale.visit_id);requireRecord(actor,visit);if(r.certificateTarget?.visitId)fail(r.certificateTarget.visitId===visit.recordID&&r.certificateTarget.expectedVisitRevision===visit.revision,'REVISION_CONFLICT');fail(visit.client_id===r.clientId&&visit.branch_id===leg.branchId&&certificateTimeEligibility(c.rules,{now:new Date().toISOString(),targetAt:visit.starts_at,expiresAt:c.product.expires_at??null}).eligible);}
  fail(positive(requested.amountMinor)<=integer(due.outstanding_minor),'CERTIFICATE_AMOUNT_EXCESS');prepared.push({requested,due,item});
 }
 const allocations=[];
 for(const {requested,due}of prepared){
  const amount=positive(requested.amountMinor);
  const move=await tx.create('product_movements',{unit_id:c.unit.recordID,kind:'consume',amount_minor:String(amount),occurred_at:at,operation_id:tx.operationId});
  const allocation=await tx.create('certificate_allocations',{client_id:r.clientId,branch_id:leg.branchId,unit_id:c.unit.recordID,product_movement_id:move.recordID,receivable_id:due.recordID,amount_minor:String(amount),allocated_at:at,operation_id:tx.operationId});allocations.push(allocation);
  await tx.update('product_movements',move.recordID,{certificate_allocation_id:allocation.recordID});
  await tx.update('receivables',due.recordID,certificateReceivableState(due,{covered:integer(due.certificate_covered_minor??0)+amount}),{expectedRevision:due.revision});
 }
 const remaining=integer(c.unit.remaining_minor)-total;await tx.update('client_product_units',c.unit.recordID,{remaining_minor:String(remaining)},{expectedRevision:c.unit.revision});
 if(remaining===0n)await tx.update('client_products',c.product.recordID,{state:'exhausted'},{expectedRevision:c.product.revision});
 return{allocations,productId:c.product.recordID,unitId:c.unit.recordID,amountMinor:String(total)};
}
export async function restoreCertificateAllocation(tx,actor,{allocationId,amountMinor,refundItemId,occurredAt}, {guardPostingDate}={}){
 const amount=positive(amountMinor),at=occurredAt??new Date().toISOString();
 const observed=await tx.get('certificate_allocations',allocationId);fail(!observed.reverses_id);
 const observedUnit=await tx.get('client_product_units',observed.unit_id),observedProduct=await tx.get('client_products',observedUnit.client_product_id),observedDue=await tx.get('receivables',observed.receivable_id);
 requireRecord(actor,observedDue);requireBranch(actor,observedDue.origin_branch_id);await guardPostingDate(tx,at,observedDue.origin_branch_id);
 await lockCertificateClients(tx,[observedProduct.client_id,observedDue.client_id]);
 const product=await tx.get('client_products',observedProduct.recordID,{lock:true}),unit=await tx.get('client_product_units',observedUnit.recordID,{lock:true}),due=await tx.get('receivables',observedDue.recordID,{lock:true}),original=await tx.get('certificate_allocations',allocationId,{lock:true});requireRecord(actor,due);requireBranch(actor,due.origin_branch_id);
 fail(due.origin_branch_id===observedDue.origin_branch_id&&product.kind==='certificate'&&unit.unit_kind==='money'&&original.unit_id===unit.recordID&&original.receivable_id===due.recordID);
 const previous=await tx.list('certificate_allocations',{where:{reverses_id:original.recordID},limit:100000});
 fail(amount+previous.reduce((n,x)=>n+positive(x.amount_minor),0n)<=positive(original.amount_minor),'CERTIFICATE_RESTORE_EXCESS');
 const remaining=integer(unit.remaining_minor)+amount;fail(remaining<=positive(unit.issued_minor)&&amount<=integer(due.certificate_covered_minor??0),'CERTIFICATE_RESTORE_EXCESS');
 const movement=await tx.create('product_movements',{unit_id:unit.recordID,kind:'restore',amount_minor:String(amount),reverses_id:original.product_movement_id,refund_item_id:refundItemId,occurred_at:at,operation_id:tx.operationId});
 const reversal=await tx.create('certificate_allocations',{client_id:due.client_id,branch_id:due.origin_branch_id,unit_id:unit.recordID,product_movement_id:movement.recordID,receivable_id:due.recordID,amount_minor:String(amount),allocated_at:at,reverses_id:original.recordID,refund_item_id:refundItemId,operation_id:tx.operationId});
 await tx.update('product_movements',movement.recordID,{certificate_allocation_id:reversal.recordID});
 await tx.update('client_product_units',unit.recordID,{remaining_minor:String(remaining)},{expectedRevision:unit.revision});
 await tx.update('receivables',due.recordID,certificateReceivableState(due,{covered:integer(due.certificate_covered_minor)-amount}),{expectedRevision:due.revision});
 if(product.state==='exhausted'&&(!product.expires_at||Date.parse(product.expires_at)>Date.now()))await tx.update('client_products',product.recordID,{state:'active'},{expectedRevision:product.revision});
 return reversal;
}
