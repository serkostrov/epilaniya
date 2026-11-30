import {integer,roundDivide} from '../math.mjs';
import {requireThat} from '../errors.mjs';
export function frozenCertificateCommission(snapshot,used=new Map()){
 const rows=snapshot.commission_breakdown,component=snapshot.component;
 requireThat(Array.isArray(rows)&&rows.length>0,'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Нет исходных ставок категории или явки',409);
 const sources=new Map();
 requireThat(Array.isArray(snapshot.sources),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Нет исходных фактов начисления',409);
 for(const source of snapshot.sources){
  requireThat(typeof source.id==='string'&&/^[1-9]\d*$/.test(source.id),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Исходный факт начисления не подтверждён',409);
  if(source.entity!=='accounting_entries'){
   requireThat(['visits','attendance_records'].includes(source.entity)&&integer(source.amount_minor)===0n&&typeof source.quantity_scaled==='string'&&/^\d+$/.test(source.quantity_scaled),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Справочный факт начисления не подтверждён',409);
   continue;
  }
  const key=`accounting_entries:${source.id}`;
  requireThat(!sources.has(key),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Исходный факт начисления повторяется',409);
  sources.set(key,integer(source.amount_minor));
 }
 let total=0n;const seen=new Set();
 for(const row of rows){
  requireThat(typeof row.accounting_entry_id==='string'&&/^[1-9]\d*$/.test(row.accounting_entry_id),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Нет исходной строки выручки',409);
  const key=`accounting_entries:${row.accounting_entry_id}`;requireThat(!seen.has(key),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Исходный факт начисления повторяется',409);seen.add(key);
  const base=integer(row.base_minor),rate=integer(row.rate_bps),returned=used.get(key)??0n;
  requireThat(sources.get(key)===base&&rate>=0n&&rate<=10000n&&returned>=0n&&(base>=0n?returned<=base:returned===0n)&&roundDivide(base*rate,10000n)===integer(row.amount_minor),'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Исходная сумма не соответствует сохранённой ставке',409);
  total+=roundDivide((base-returned)*rate,10000n);
 }
 requireThat(seen.size===sources.size,'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','Исходные ставки покрывают не все факты начисления',409);
 for(const key of used.keys())requireThat(seen.has(key),'PAYROLL_ADJUSTMENT_UNRELATED_SOURCE','Возврат не относится к исходной категории или явке',409);
 if(component.floor_minor!==undefined&&total<integer(component.floor_minor))total=integer(component.floor_minor);
 if(component.cap_minor!==undefined&&total>integer(component.cap_minor))total=integer(component.cap_minor);
 return integer(total);
}
