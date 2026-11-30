import {integer,roundDivide} from '../math.mjs';
import {requireThat} from '../errors.mjs';
import {frozenCertificateCommission} from './certificate-payroll-adjustment.mjs';

const positiveId=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const proven=condition=>requireThat(condition,'PAYROLL_PRIOR_ORIGIN_COMMISSION_REQUIRED','Нет подтверждённой связи исходного начисления и его сторно',409);

// The proof is created by exact native-row hydration, never by a command body.
// Historical rounded amounts stay frozen; each original funds only its own
// remaining commission before the unchanged component floor/cap are applied.
export function frozenCertificateOriginCommission(snapshot,proof,used=new Map()){
 frozenCertificateCommission(snapshot);
 proven(proof?.version===1&&Array.isArray(proof.entries)&&Array.isArray(proof.origins)&&proof.origins.length>0&&used instanceof Map&&positiveId(snapshot.component.network_id));
 const rows=new Map(snapshot.commission_breakdown.map(row=>[row.accounting_entry_id,row])),entries=new Map();
 for(const entry of proof.entries){
  proven(entry&&typeof entry==='object'&&!Array.isArray(entry)&&entry.network_id===snapshot.component.network_id);
  const row=rows.get(entry.recordID);
  proven(positiveId(entry.recordID)&&!entries.has(entry.recordID)&&row&&integer(entry.amount_minor)===integer(row.base_minor)&&entry.source_entity===row.source_entity&&entry.source_record_id===row.source_record_id);
  const base=integer(row.base_minor);
  proven(base<0n?entry.kind==='reversal'&&positiveId(entry.reverses_id):entry.kind==='revenue'&&!entry.reverses_id);
  entries.set(entry.recordID,entry);
 }
 proven(entries.size===rows.size);
 const seen=new Set(),originals=new Set();let total=0n;
 for(const origin of proof.origins){
  proven(origin&&typeof origin==='object'&&!Array.isArray(origin));
  const id=origin.originalAccountingEntryId,entry=entries.get(id),row=rows.get(id),key=`accounting_entries:${id}`;
  proven(positiveId(id)&&!seen.has(id)&&entry?.kind==='revenue'&&row&&integer(row.base_minor)>=0n&&positiveId(entry.accounting_policy_id)&&Array.isArray(origin.historicalReversalAccountingEntryIds));
  seen.add(id);originals.add(key);let historicalAmount=0n,capacity=integer(row.base_minor);
  for(const negativeId of origin.historicalReversalAccountingEntryIds){
   const negative=entries.get(negativeId),negativeRow=rows.get(negativeId);
   proven(positiveId(negativeId)&&!seen.has(negativeId)&&negative?.kind==='reversal'&&negative.reverses_id===id&&negative.accounting_policy_id===entry.accounting_policy_id&&negativeRow&&integer(negativeRow.base_minor)<0n);
   seen.add(negativeId);historicalAmount+=integer(negativeRow.amount_minor);capacity+=integer(negativeRow.base_minor);
  }
  proven(capacity>=0n);
  const initial=integer(row.amount_minor)+historicalAmount;
  requireThat(initial>=0n,'PAYROLL_PRIOR_ORIGIN_COMMISSION_EXCESS','Исторические сторно превышают исходное начисление',409);
  const returned=integer(used.get(key)??0n);
  requireThat(returned>=0n&&returned<=capacity,'PAYROLL_ADJUSTMENT_SOURCE_EXCESS','Возвраты превышают остаток исходного основания',409);
  const raw=roundDivide((integer(row.base_minor)-returned)*integer(row.rate_bps),10000n)+historicalAmount;
  total+=raw<0n?0n:raw;
 }
 proven(seen.size===rows.size);
 for(const key of used.keys())requireThat(originals.has(key),'PAYROLL_ADJUSTMENT_UNRELATED_SOURCE','Возврат не относится к исходному начислению',409);
 if(snapshot.component.floor_minor!==undefined&&total<integer(snapshot.component.floor_minor))total=integer(snapshot.component.floor_minor);
 if(snapshot.component.cap_minor!==undefined&&total>integer(snapshot.component.cap_minor))total=integer(snapshot.component.cap_minor);
 return integer(total);
}
