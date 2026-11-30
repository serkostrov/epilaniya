import {publishBonusPolicy} from '../finance/bonus-policy-publish.mjs';
import {saveLeadAutomationRules} from '../crm/lead-automation-config.mjs';
import {saveIncomingLeadRules} from '../crm/lead-message-rules.mjs';
import {definitions} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {integer,evaluateFormula} from '../math.mjs';
import {saveLeadPipeline} from '../crm/lead-pipeline.mjs';
import {readReportRows} from '../reporting/report-source.mjs';

// Use declared fields, not transport metadata. Missing optional values round-trip
// through Compose as absent values; they have the same meaning as null.
const publicationFields=new Set(['publication_state','published_by','published_at','content_hash']);
export function motivationSchemeLegacyContent(scheme){return Object.fromEntries(definitions.motivation_schemes.fields.filter(f=>!publicationFields.has(f.name)).map(f=>[f.name,scheme[f.name]]));}
export const motivationSchemeGraphHash=(scheme,children)=>`graph-v1:${digest(motivationSchemeGraph(scheme,children))}`;
function graphFields(handle,row){return Object.fromEntries(definitions[handle].fields.filter(f=>!publicationFields.has(f.name)&&f.name!=='effective_to').map(f=>[f.name,row[f.name]??null]));}
export function motivationSchemeGraph(scheme,children){
 const components=children.filter(c=>c.scheme_id===scheme.recordID);
 requireThat(components.length,'MOTIVATION_COMPONENTS_REQUIRED','В схеме нет компонентов',409);
 const ids=new Set(),codes=new Set();
 for(const component of components){
  requireThat(component.recordID&&component.network_id===scheme.network_id&&!ids.has(component.recordID)&&component.code&&!codes.has(component.code),'SCHEME_GRAPH_INVALID','Неполный или неоднозначный состав компонентов схемы',409);
  ids.add(component.recordID);codes.add(component.code);
  for(const field of definitions.motivation_components.fields.filter(f=>f.required))requireThat(component[field.name]!==undefined&&component[field.name]!==null&&component[field.name]!=='','SCHEME_GRAPH_INVALID',`Не заполнено поле компонента «${field.label}»`,409,{componentId:component.recordID,field:field.name});
  integer(component.sort_order,'sort_order');
 }
 components.sort((a,b)=>integer(a.sort_order)<integer(b.sort_order)?-1:integer(a.sort_order)>integer(b.sort_order)?1:a.recordID.localeCompare(b.recordID));
 return{recordID:scheme.recordID,...graphFields('motivation_schemes',scheme),components:components.map(c=>({recordID:c.recordID,...graphFields('motivation_components',c)}))};
}
export function requireMotivationSchemeIntegrity(scheme,children){
 const hash=scheme.content_hash;
 requireThat(typeof hash==='string'&&(/^[a-f0-9]{64}$/.test(hash)||/^graph-v1:[a-f0-9]{64}$/.test(hash)),'SCHEME_INTEGRITY_REQUIRED','Нет доказательства целостности опубликованной схемы; требуется проверенная публикация версии',409,{schemeId:scheme.recordID});
 // A tagged graph proof never falls back to the historical parent-only proof.
 if(hash.startsWith('graph-v1:')){
  const graph=motivationSchemeGraph(scheme,children);
  requireThat(hash===`graph-v1:${digest(graph)}`,'SCHEME_GRAPH_CHANGED','Состав или содержание опубликованной схемы изменилось',409,{schemeId:scheme.recordID,assurance:'graph-v1'});
  return{...graph,assurance:'graph-v1'};
 }
 const exact=hash===digest(motivationSchemeLegacyContent(scheme));
 // Old publication hashed effective_to. Explicit supersession may close an
 // originally unbounded version without changing that historical evidence.
 // Verify the original preimage rather than manufacturing a replacement hash.
 const unbounded={...scheme};delete unbounded.effective_to;
 const lifecycle=scheme.effective_to&&(hash===digest(motivationSchemeLegacyContent(unbounded))||hash===digest(motivationSchemeLegacyContent({...unbounded,effective_to:null})));
 requireThat(exact||lifecycle,'SCHEME_GRAPH_CHANGED','Содержание исторической схемы не совпало с сохранённым хешем',409,{schemeId:scheme.recordID,assurance:'legacy-parent'});
 const components=children.filter(c=>c.scheme_id===scheme.recordID).sort((a,b)=>Number(a.sort_order)-Number(b.sort_order)||a.recordID.localeCompare(b.recordID));
 requireThat(components.length,'MOTIVATION_COMPONENTS_REQUIRED','В схеме нет компонентов',409);
 return{components,assurance:exact?'legacy-parent':'legacy-parent-lifecycle'};
}
async function schemeChildren(tx,scheme){return tx.query?readReportRows(tx,'motivation_components',{where:{scheme_id:scheme.recordID}}):tx.list('motivation_components',{where:{scheme_id:scheme.recordID},limit:Number.MAX_SAFE_INTEGER});}
export async function createPolicyDraft(tx,handle,values){
 requireThat(definitions[handle]?.versioned,'NOT_VERSIONED','Для сущности нет версий');
 requireThat(values.policy_key,'REQUIRED_FIELD','Укажите ключ правила');
 await tx.lock(`policy:${tx.networkId}:${handle}`);
 const peers=await tx.list(handle,{where:{policy_key:values.policy_key},limit:100000});
 const version=peers.reduce((max,p)=>integer(p.version)>max?integer(p.version):max,0n)+1n;
 return tx.create(handle,{...values,version:version.toString(),publication_state:'draft'},{audit:true});
}
export async function selectPolicy(tx,handle,{id,branchId,at=new Date().toISOString(),key}={}) {
 const all=id?[await tx.get(handle,id)]:await tx.list(handle,{where:{publication_state:'published'}});
 const candidates=all.filter(p=>p.publication_state==='published'&&p.effective_from&&p.effective_from<=at&&(!p.effective_to||p.effective_to>at)&&(!key||p.policy_key===key)&&(!p.branch_ids?.length||p.branch_ids.includes(String(branchId))));
 requireThat(candidates.length===1,candidates.length?'AMBIGUOUS_POLICY':'POLICY_NOT_PUBLISHED',candidates.length?'Пересекаются действующие правила':'Нет опубликованных правил для операции',409,{family:handle,branchId});return candidates[0];
}
export function validatePolicy(handle,p){
 for(const f of definitions[handle].fields)if(f.required_on_publish)requireThat(p[f.name]!==undefined&&p[f.name]!==null&&p[f.name]!=='','INCOMPLETE_POLICY',`Не заполнено правило «${f.label}»`,422,{field:f.name});
 requireThat(p.effective_from&&!Number.isNaN(Date.parse(p.effective_from))&&(!p.effective_to||p.effective_from<p.effective_to),'INVALID_POLICY_PERIOD','Некорректный период действия');
 if(handle==='sales_policies'){
   requireThat(['any_outstanding','overdue_only'].includes(p.debt_basis),'INCOMPLETE_POLICY','Выберите основание блокировки по долгу');
   requireThat(integer(p.debt_threshold_minor??0)>=0n,'INVALID_POLICY','Порог долга не может быть отрицательным');
   requireThat(Array.isArray(p.allocation_order_json)&&p.allocation_order_json.length>0&&p.allocation_order_json.every(x=>['due_at','origin_branch_id','sequence','recordID'].includes(x)),'INVALID_POLICY','Порядок зачёта: due_at, origin_branch_id, sequence, recordID');
 }
 if(handle==='booking_policies')for(const name of ['slot_step_minutes','booking_horizon_days','hold_minutes'])requireThat(integer(p[name])>0n,'INVALID_POLICY',`Параметр ${name} должен быть положительным`);
 if(handle==='motivation_schemes')for(const t of p.test_cases_json??[])requireThat(evaluateFormula(t.expression,t.variables).toString()===String(t.expected),'FORMULA_TEST_FAILED','Пример формулы не сошёлся');
}
export async function publishPolicy(tx,actor,request){
 if(request.mode==='bonus_policy')return publishBonusPolicy(tx,actor,request);
 if(request.mode==='lead_automation_rules')return saveLeadAutomationRules(tx,actor,request);
 if(request.mode==='lead_incoming_rules')return saveIncomingLeadRules(tx,actor,request);
 if(request.mode==='lead_pipeline')return saveLeadPipeline(tx,actor,request);
 const handle=request.module;requireThat(definitions[handle]?.versioned,'NOT_VERSIONED','Для сущности нет версий');
 await tx.lock(`policy:${tx.networkId}:${handle}`);const p=await tx.get(handle,request.recordId,{lock:true});
 requireThat(p.publication_state==='draft','POLICY_IMMUTABLE','Опубликованная версия неизменяема',409);
 const full={...p,...(request.effectiveFrom?{effective_from:request.effectiveFrom}:{}),...(request.effectiveTo?{effective_to:request.effectiveTo}:{})};
 if(p.supersedes_id){
   const start=Date.parse(full.effective_from),end=full.effective_to?Date.parse(full.effective_to):Infinity;
   requireThat(Number.isFinite(start)&&(end===Infinity||Number.isFinite(end))&&start<end,'INVALID_POLICY_PERIOD','Некорректный период действия');
   full.effective_from=new Date(start).toISOString();
   if(full.effective_to)full.effective_to=new Date(end).toISOString();
 }
 validatePolicy(handle,full);
 const peers=await tx.list(handle,{where:{publication_state:'published'},...(p.supersedes_id?{limit:100000}:{})});
 let predecessor=null;
 if(p.supersedes_id){
   const now=Date.now(),start=Date.parse(full.effective_from),end=full.effective_to?Date.parse(full.effective_to):Infinity;
   requireThat(Number.isFinite(start)&&(end===Infinity||Number.isFinite(end))&&start<end,'INVALID_POLICY_PERIOD','Некорректный период действия');
   requireThat(start>=now-60000,'POLICY_SUPERSESSION_RETROACTIVE','Замена версии не может начинаться в прошлом',409);
   predecessor=await tx.get(handle,p.supersedes_id,{lock:true});
   requireThat(p.network_id===tx.networkId&&predecessor.network_id===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
   requireThat(predecessor.module===handle&&predecessor.policy_key===p.policy_key,'POLICY_SUPERSESSION_FAMILY','Предыдущая версия относится к другому семейству правил',409);
   requireThat(predecessor.publication_state==='published','POLICY_SUPERSESSION_NOT_CURRENT','Предыдущая версия не опубликована',409);
   requireThat(integer(p.version)>integer(predecessor.version),'POLICY_SUPERSESSION_VERSION','Новая версия должна быть выше предыдущей',409);
   requireThat(peers.length<100000,'POLICY_HISTORY_LIMIT','Не удалось полностью проверить версии правил',409);
   const family=peers.filter(x=>x.network_id===tx.networkId&&x.policy_key===p.policy_key);
   for(const x of family){
     const from=Date.parse(x.effective_from),to=x.effective_to?Date.parse(x.effective_to):Infinity;
     requireThat(Number.isFinite(from)&&(to===Infinity||Number.isFinite(to))&&from<to,'INVALID_POLICY_PERIOD','Некорректный период опубликованной версии',409);
   }
   const current=family.filter(x=>Date.parse(x.effective_from)<=now&&(!x.effective_to||Date.parse(x.effective_to)>now));
   requireThat(current.length===1&&current[0].recordID===predecessor.recordID,'POLICY_SUPERSESSION_NOT_CURRENT','Заменить можно только единственную текущую версию',409);
   requireThat(Date.parse(predecessor.effective_from)<start&&(!predecessor.effective_to||start<=Date.parse(predecessor.effective_to)),'INVALID_POLICY_PERIOD','Новая версия должна закрывать период предыдущей');
   requireThat(!family.some(x=>x.recordID!==predecessor.recordID&&(!x.effective_to||Date.parse(x.effective_to)>start)&&(end===Infinity||end>Date.parse(x.effective_from))),'POLICY_PERIOD_OVERLAP','Периоды версий пересекаются',409);
 }else{
   requireThat(!peers.some(x=>x.policy_key===p.policy_key&&(!x.effective_to||x.effective_to>full.effective_from)&&(!full.effective_to||full.effective_to>x.effective_from)),'POLICY_PERIOD_OVERLAP','Периоды версий пересекаются',409);
 }
 const content=handle==='motivation_schemes'?motivationSchemeGraph(full,await schemeChildren(tx,full)):Object.fromEntries(definitions[handle].fields.filter(f=>!['published_by','published_at','content_hash','publication_state'].includes(f.name)).map(f=>[f.name,full[f.name]]));
 // One shared UTC boundary closes the lifecycle without rewriting historical content.
 if(predecessor){
  const patch={effective_to:full.effective_from};
  if(handle==='motivation_schemes'){
   const children=await schemeChildren(tx,predecessor);requireMotivationSchemeIntegrity(predecessor,children);
  }
  await tx.update(handle,predecessor.recordID,patch,{audit:true});
 }
 const published=await tx.update(handle,p.recordID,{publication_state:'published',effective_from:full.effective_from,effective_to:full.effective_to??null,published_by:actor.id,published_at:new Date().toISOString(),content_hash:handle==='motivation_schemes'?`graph-v1:${digest(content)}`:digest(content)},{audit:true});
 const release=await tx.create('config_releases',{version:`${handle}/${p.policy_key}/${p.version}`,state:'applied',artifact_manifest_json:{module:handle,recordId:p.recordID,...(predecessor?{supersededId:predecessor.recordID}:{})},dependencies_json:{},checksums_json:{content:published.content_hash},validation_report_json:{valid:true},approved_by:actor.id,applied_at:new Date().toISOString()});
 return{policy:published,release};
}
