import {requireThat} from '../errors.mjs';

/** Resolve the provider service in the branch, following native payroll's
 * branch alias first and catalog alias only with an exact branch offer. */
export function payrollSourceServiceMapping({aliases,offers,network,branch,tenant,sourceServiceId}) {
 const relevant=aliases.filter(a=>a.source_system==='yclients' && a.entity_kind==='services' && a.external_id===sourceServiceId);
 let matches=relevant.filter(a=>a.source_tenant===tenant);
 if(!matches.length) matches=relevant.filter(a=>['epilaniya-catalog-20260925','624783'].includes(a.source_tenant));
 const fail=ok=>requireThat(ok,'PAYROLL_PAID_SERVICE_UNMAPPED','Нет единственного точного сопоставления услуги и предложения филиала',409);
 fail(matches.length===1);const mapping=matches[0];fail(mapping.network_id===network && mapping.target_module==='services');
 if(mapping.source_tenant!==tenant) {
  const linked=aliases.filter(a=>a.source_system==='yclients'&&a.source_tenant===mapping.source_tenant&&a.entity_kind==='service_offers'&&a.external_id===`${tenant}:${sourceServiceId}`);
  fail(linked.length===1 && linked[0].network_id===network && linked[0].target_module==='service_offers');
  const offer=offers.filter(o=>o.recordID===linked[0].target_record_id);fail(offer.length===1&&offer[0].network_id===network&&offer[0].branch_id===branch&&offer[0].service_id===mapping.target_record_id);
 }
 return mapping;
}
