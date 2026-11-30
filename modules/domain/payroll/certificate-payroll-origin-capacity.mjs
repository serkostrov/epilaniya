import {integer,stable} from '../math.mjs';
import {requireThat} from '../errors.mjs';
import {requireRecord} from '../access/auth.mjs';
import {digest} from '../store.mjs';
import {frozenCertificateCommission} from './certificate-payroll-adjustment.mjs';
import {definitions} from '../config.mjs';

const positiveId=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const proven=(condition)=>requireThat(condition,'PAYROLL_PRIOR_ACCOUNTING_PROOF_REQUIRED','Нет неизменного основания исходной выручки и сторно',409);
const lifecycleFields=new Set(['publication_state','published_at','published_by','effective_to']);
const immutablePolicy=policy=>stable({recordID:policy.recordID,...Object.fromEntries(definitions.accounting_policies.fields.filter(field=>!lifecycleFields.has(field.name)).map(field=>[field.name,policy[field.name]]))});
const policyVersion=(policy,id,networkId)=>{
 proven(policy&&typeof policy==='object'&&!Array.isArray(policy)&&policy.recordID===id&&policy.network_id===networkId&&positiveId(policy.version)&&typeof policy.policy_key==='string'&&policy.policy_key.length>0&&/^[a-f0-9]{64}$/.test(policy.content_hash??''));
 return immutablePolicy(policy);
};
const certificateIdentity=entry=>stable(Object.fromEntries(['source_entity','sale_item_id','client_id','branch_id','certificate_component','certificate_origin_sale_id','certificate_seller_id','certificate_service_delivery_id','certificate_source_anchor_json'].map(key=>[key,entry[key]])));

// Rates and rounded amounts remain in the original snapshot. This proof only
// reduces each original's return capacity by its already frozen reversals.
export async function certificatePriorOriginCapacity(tx,actor,{frozen,priorRun,source}){
 frozenCertificateCommission(frozen);
 const runId=priorRun.policy_versions_json?.scope?.accountingRunId;
 proven(positiveId(runId));
 const run=await tx.get('calculation_runs',runId);requireRecord(actor,run);
 proven(run.recordID===runId&&run.kind==='accounting'&&run.state==='succeeded'&&Number.isFinite(Date.parse(run.activated_at))&&run.policy_versions_json&&typeof run.policy_versions_json==='object'&&!Array.isArray(run.policy_versions_json));
 const breakdown=new Map(frozen.commission_breakdown.map(row=>[row.accounting_entry_id,row]));
 const rows=new Map(),policies=new Map(),capacity=new Map(),origins=new Map();
 for(const source of frozen.sources.filter(source=>source.entity==='accounting_entries')){
  const entry=await tx.get('accounting_entries',source.id);requireRecord(actor,entry);
  const row=breakdown.get(source.id),amount=integer(source.amount_minor);
  proven(row&&entry.recordID===source.id&&entry.calculation_run_id===runId&&integer(entry.amount_minor)===amount&&integer(row.base_minor)===amount);
  proven(typeof row.source_entity==='string'&&row.source_entity.length>0&&typeof row.source_record_id==='string'&&row.source_record_id.length>0&&entry.source_entity===row.source_entity&&entry.source_record_id===row.source_record_id);
  if(entry.source_entity==='certificate_recognition')proven(typeof entry.certificate_component==='string'&&entry.certificate_component.length>0&&positiveId(entry.certificate_service_delivery_id)&&entry.certificate_service_delivery_id===row.service_delivery_id);
  proven(amount<0n?entry.kind==='reversal'&&positiveId(entry.reverses_id):entry.kind==='revenue'&&!entry.reverses_id);
  const policyId=entry.accounting_policy_id,version=run.policy_versions_json[policyId];
  proven(positiveId(policyId)&&version?.publication_state==='published');const originalVersion=policyVersion(version,policyId,actor.networkId);
  if(!policies.has(policyId)){
   const policy=await tx.get('accounting_policies',policyId);requireRecord(actor,policy);
   proven(digest(policyVersion(policy,policyId,actor.networkId))===digest(originalVersion));policies.set(policyId,originalVersion);
  }
  rows.set(source.id,entry);if(amount>=0n){capacity.set(`accounting_entries:${source.id}`,amount);origins.set(source.id,{originalAccountingEntryId:source.id,historicalReversalAccountingEntryIds:[]});}
 }
 for(const entry of rows.values())if(integer(entry.amount_minor)<0n){
  const original=rows.get(entry.reverses_id);
  proven(original&&original.kind==='revenue'&&integer(original.amount_minor)>0n&&original.accounting_policy_id===entry.accounting_policy_id);
  if(entry.source_entity==='certificate_recognition')proven(digest(certificateIdentity(entry))===digest(certificateIdentity(original)));
  const key=`accounting_entries:${original.recordID}`,remaining=capacity.get(key)+integer(entry.amount_minor);
  proven(remaining>=0n);capacity.set(key,remaining);
  origins.get(original.recordID).historicalReversalAccountingEntryIds.push(entry.recordID);
 }
 const currentOriginal=rows.get(source.reverses_id);
 proven(currentOriginal&&currentOriginal.kind==='revenue'&&integer(currentOriginal.amount_minor)>0n&&source.accounting_policy_id===currentOriginal.accounting_policy_id&&positiveId(source.calculation_run_id)&&digest(certificateIdentity(source))===digest(certificateIdentity(currentOriginal)));
 const sourceRun=await tx.get('calculation_runs',source.calculation_run_id);requireRecord(actor,sourceRun);
 proven(sourceRun.recordID===source.calculation_run_id&&sourceRun.kind==='accounting'&&sourceRun.state==='succeeded'&&Number.isFinite(Date.parse(sourceRun.activated_at)));
 proven(sourceRun.policy_versions_json?.[source.accounting_policy_id]?.publication_state==='published');
 proven(digest(policyVersion(sourceRun.policy_versions_json?.[source.accounting_policy_id],source.accounting_policy_id,actor.networkId))===digest(policies.get(source.accounting_policy_id)));
 const commissionProof=stable({version:1,entries:[...rows.values()],origins:[...origins.values()]});
 return{capacity,commissionProof,evidence:stable({accountingRun:run,sourceAccountingRun:sourceRun,policies:[...policies.values()],commissionProof,remainingByOriginal:[...capacity].map(([key,amount])=>({key,amount_minor:amount.toString()}))})};
}
