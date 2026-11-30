import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {requireBranch} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {digest,identifier} from '../store.mjs';
import {SOURCE_OWNER_ALIAS_SHA256,loadSourceOwnerAliases,verifySourceOwnerAliasClaim} from './source-opening-owner-alias.mjs';
import {canonicalRenderedOpeningRule} from './source-opening-rule.mjs';
import {SOURCE_OPENING_SHA256,openingQuantity,verifySourceOpeningProduct} from './source-opening-product.mjs';

export const OPENING_MAPPING_VERSION='yclients-opening-v1';
export const OPENING_MODULE='yclients_package_openings';
export const OWNER_POLICY_VERSION='package-owner-active-contact-exact-v1';
const ID=/^[1-9][0-9]*$/,HASH=/^[a-f0-9]{64}$/;
const fail=(ok,code,status=422)=>requireThat(ok,code,'Проверка начального остатка источника не пройдена',status);
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const active=x=>x===true||x==='true'||x==='1'||x===1;
const instant=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toISOString():null;
const normalized=x=>String(x??'').normalize('NFKC').toLowerCase().replaceAll('ё','е').trim().replace(/\s+/g,' ');
export const openingNameTokens=x=>(normalized(x).match(/[а-яa-z]+/g)??[]).sort();
const fullName=x=>typeof x==='string'&&!/[.\u2026\d@]/.test(x)&&openingNameTokens(x).length>=2&&openingNameTokens(x).every(t=>t.length>1);
const phone=x=>{const raw=String(x??'').trim();if(!/^[+\d\s()-]+$/.test(raw))return null;const d=raw.replace(/\D/g,'');return /^[78]\d{10}$/.test(d)&&!/^([0-9])\1{9}$/.test(d.slice(1))?'7'+d.slice(1):null;};
const email=x=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(x??'').trim())?String(x).trim().toLowerCase():null;
const crmName=x=>String(x??'').split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!phone(s)&&!email(s)).join(' ');
const same=(a,b)=>a===undefined||b===undefined?a===b:digest(a)===digest(b);
const sameSet=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&same([...a].sort(),[...b].sort());
const idList=x=>Array.isArray(x)&&x.every(v=>typeof v==='string'&&ID.test(v))&&new Set(x).size===x.length;

function sourceDayExpiry(text){
 const match=/^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
 if(!match||match[3]==='0000')return null;
 const day=`${match[3]}-${match[2]}-${match[1]}`,midnight=new Date(`${day}T00:00:00.000Z`);
 if(!Number.isFinite(midnight.getTime())||midnight.toISOString().slice(0,10)!==day)return null;
 // Source branches use UTC+03:00 at the cutover. Date-only expiry is
 // inclusive; preserve the last millisecond of that local source day.
 return new Date(midnight.getTime()+21*3600000-1).toISOString();
}
function provenInstanceTypes(packet,instances){
 fail(Array.isArray(packet.instanceTypeEvidence)&&packet.instanceTypeEvidence.length>0,'OPENING_TYPE_PAGE_EVIDENCE_REQUIRED');
 const derived=new Map(),observed=new Set(),pages=new Set(),counts=new Map();
 for(const page of packet.instanceTypeEvidence){
  let url;try{url=new URL(page?.url);}catch{fail(false,'OPENING_TYPE_PAGE_EVIDENCE_INVALID');}
  const type=page.sourceTypeId,number=url.searchParams.get('page')||'1',count=String(page.count??'');
  const typeFilters=[...url.searchParams.getAll('type[0]'),...url.searchParams.getAll('type[]')];
  // The source's Show button emits type[] and an empty first-page parameter.
  // Both observed forms must still prove one exact type and one logical page.
  fail(ID.test(type??'')&&url.origin==='https://yclients.ru'&&url.pathname==='/group_loyalty_abonements/624783'&&typeFilters.length===1&&typeFilters[0]===type&&![...url.searchParams.keys()].some(k=>/^type\[/.test(k)&&k!=='type[0]'&&k!=='type[]')&&ID.test(number)&&url.searchParams.getAll('page').length<=1&&url.searchParams.get('editable_length')==='100'&&/^\d+$/.test(count)&&Number.isSafeInteger(Number(count))&&instant(page.capturedAt)&&idList(page.ids),'OPENING_TYPE_PAGE_EVIDENCE_INVALID');
  const key=`${type}:${number}`,total=Number(count),offset=(Number(number)-1)*100;
  fail(!pages.has(key)&&Number.isSafeInteger(offset)&&offset<Math.max(total,1)&&page.ids.length===Math.min(100,Math.max(0,total-offset))&&(!counts.has(type)||counts.get(type)===total),'OPENING_TYPE_PAGE_EVIDENCE_INVALID');
  pages.add(key);counts.set(type,total);
  // Type pages may be captured later than the pinned instance cutover. Keep
  // every observed ID in raw provenance, but grant no mapping to later sales.
  for(const id of page.ids){fail(!observed.has(id),'OPENING_TYPE_PAGE_INSTANCE_INVALID');observed.add(id);if(instances.has(id))derived.set(id,type);}
 }
 fail(Array.isArray(packet.instanceTypes)&&packet.instanceTypes.length===derived.size&&packet.instanceTypes.every(x=>object(x)&&ID.test(x.sourceInstanceId??'')&&derived.get(x.sourceInstanceId)===x.sourceTypeId)&&new Set(packet.instanceTypes.map(x=>x.sourceInstanceId)).size===derived.size,'OPENING_RULE_TYPE_MISMATCH');
 return derived;
}

function sourceOwner(raw){
 const attributes=Array.isArray(raw.ownerAttributes)?raw.ownerAttributes:Object.entries(raw.ownerAttributes??{});
 fail(attributes.every(x=>Array.isArray(x)&&x.length===2),'OPENING_SOURCE_OWNER_INVALID');
 const lines=raw.cells[5].split(/\r?\n/).map(s=>s.trim()).filter(Boolean),displayPhone=phone(lines[0]);
 const phones=[...new Set([...attributes.filter(x=>x[0]==='data-client_phone').map(x=>phone(x[1])),displayPhone].filter(Boolean))];
 const emails=[...new Set(attributes.filter(x=>x[0]==='data-client_email').map(x=>email(x[1])).filter(Boolean))];
 fail(phones.length<=1&&emails.length<=1,'OPENING_SOURCE_OWNER_CONFLICT');
 let name=lines.slice(displayPhone?1:0).join(' ');if(name.startsWith('(')&&name.endsWith(')'))name=name.slice(1,-1).trim();
 return{phone:phones[0]??null,email:emails[0]??null,fullName:name};
}
function sourcePools(text){
 if(text.trim()==='Нет услуг')return[];
 const lines=text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
 return lines.map((line,i)=>{const match=/^(.+)\s+\(x(\d+)\)$/.exec(line);fail(match&&!/\(x\d+\)/.test(match?.[1]??''),'OPENING_SOURCE_BALANCE_UNRESOLVED');return{poolKey:`p${i}`,quantity:BigInt(match[2])*10000n,label:match[1]};});
}

/** Native attachments were hashed and records bound by WF-27 before this call. */
export function loadOpeningEvidence(r,{files}){
 fail(files instanceof Map,'OPENING_ATTACHMENTS_REQUIRED');
 const documents=new Map();let ownerAliasBytes=null;
 for(const [id,file]of files){const bytes=fs.readFileSync(file),sha=createHash('sha256').update(bytes).digest('hex');fail(sha===r.checksums[id],'IMPORT_CHECKSUM_MISMATCH',409);if(sha===SOURCE_OWNER_ALIAS_SHA256)ownerAliasBytes=bytes;if(sha===SOURCE_OPENING_SHA256||r.records.some(row=>row.data?.rules?.proofFileSha256===sha)){try{documents.set(sha,JSON.parse(bytes.toString('utf8')));}catch{fail(false,'OPENING_EVIDENCE_JSON_INVALID');}}}
 const source=documents.get(SOURCE_OPENING_SHA256);fail(source&&Array.isArray(source.pages)&&source.pages.length===113,'OPENING_PINNED_SOURCE_REQUIRED');
 const instances=new Map();
 for(const [index,page]of source.pages.entries()){
  const url=new URL(page.url);fail(url.pathname==='/group_loyalty_abonements/624783'&&Number(url.searchParams.get('page'))===index+1&&Number(page.count)===11245&&page.rows?.length===(index===112?45:100)&&instant(page.capturedAt),'OPENING_SOURCE_INCOMPLETE');
  for(const raw of page.rows){const match=/^\/group_loyalty_abonements\/show\/624783\/([1-9][0-9]*)$/.exec(raw.sourceHref??'');fail(match&&Array.isArray(raw.cells)&&raw.cells.length===10&&raw.cells.every(x=>typeof x==='string')&&!instances.has(match?.[1]),'OPENING_SOURCE_ID_INVALID');instances.set(match[1],{raw,capturedAt:page.capturedAt});}
 }
 fail(instances.size===11245,'OPENING_SOURCE_INCOMPLETE');
 const aliasClaimed=r.records.some(row=>row?.data?.ownerProof?.aliasSource!==undefined);
 fail(!aliasClaimed||ownerAliasBytes!==null,'OPENING_OWNER_ALIAS_ATTACHMENT_REQUIRED');
 const ownerAliases=aliasClaimed?loadSourceOwnerAliases(ownerAliasBytes,instances):undefined;
 return{instances,documents,ownerAliases};
}

/** Independently recover complete category membership from the attached raw catalogs. */
export function renderedCategoryCatalog(document,sourceAsOf){
 const check=(ok,code='OPENING_CATEGORY_PROOF_INVALID')=>fail(ok,code);
 const keys=(v,allowed)=>object(v)&&Object.keys(v).every(k=>allowed.includes(k));
 check(keys(document,['format','sourceSystem','sourceTenant','categories'])&&document.format==='epilaniya.package-category-services-proof.v1'&&document.sourceSystem==='yclients'&&document.sourceTenant==='624783'&&Array.isArray(document.categories));
 const result=new Map();
 for(const category of document.categories){
  check(keys(category,['sourceCategoryId','categoryName','capturedAt','sourceBranchIds','complete','pages','rawSourceJson','branchEligibilityBasis'])&&typeof category.categoryName==='string'&&normalized(category.categoryName)&&!result.has(normalized(category.categoryName))&&ID.test(category.sourceCategoryId??'')&&category.complete===true&&category.branchEligibilityBasis==='exactpresent_currentbranchcatalog'&&idList(category.sourceBranchIds)&&category.sourceBranchIds.length>0&&instant(category.capturedAt)&&Array.isArray(category.pages)&&category.pages.length>0);
  const observed=value=>{const at=instant(value),end=Date.parse(category.capturedAt);check(at&&Date.parse(at)<=end&&end-Date.parse(at)<=86400000&&(!sourceAsOf||Math.abs(Date.parse(at)-Date.parse(sourceAsOf))<=86400000),'OPENING_CATEGORY_PROOF_STALE');};
  const members=[],seenPages=new Set();let total=null,size=null;
  for(const page of category.pages){
   check(keys(page,['page','pageSize','totalCount','url','capturedAt','rows','rawSourceJson','headerText','paginationObserved'])&&Number.isSafeInteger(page.page)&&page.page>=1&&Number.isSafeInteger(page.pageSize)&&page.pageSize>=1&&page.pageSize<=100&&Number.isSafeInteger(page.totalCount)&&page.totalCount>=1&&page.url===`https://yclients.ru/group_services/services_in_category/624783/${category.sourceCategoryId}`&&Array.isArray(page.rows)&&!seenPages.has(page.page));observed(page.capturedAt);
   check((total===null||total===page.totalCount)&&(size===null||size===page.pageSize));total=page.totalCount;size=page.pageSize;seenPages.add(page.page);
   const offset=(page.page-1)*size;check(offset<total&&page.rows.length===Math.min(size,total-offset));
   const header=/^услуги\s*:?\s*(\d+)$/.exec(normalized(page.headerText));check(header&&Number(header[1])===total,'OPENING_CATEGORY_HEADER_MISMATCH');
   const raw=page.rawSourceJson,network=raw?.networkCategoryPage,countPage=raw?.networkCategoryCountPage,catalogs=raw?.branchCatalogs;
   check(object(network)&&network.url===page.url&&network.capturedAt===page.capturedAt&&Array.isArray(network.rows)&&network.rows.length===page.rows.length&&object(countPage)&&countPage.url==='https://yclients.ru/group_services/624783'&&typeof countPage.dom==='string');observed(countPage.capturedAt);
   const esc=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
   check(new RegExp(esc(category.categoryName)+'.{0,80}Услуги\\s*:?\\s*'+total+'\\b','s').test(countPage.dom),'OPENING_CATEGORY_HEADER_MISMATCH');
   check(Array.isArray(catalogs)&&catalogs.length===category.sourceBranchIds.length&&sameSet(catalogs.map(c=>c?.sourceBranchId),category.sourceBranchIds));
   for(const catalog of catalogs){
    check(catalog.url===`https://yclients.ru/settings/service_categories/${catalog.sourceBranchId}/`&&catalog.sourceCategoryId===category.sourceCategoryId&&normalized(catalog.categoryName)===normalized(category.categoryName)&&([null,undefined,'none'].includes(catalog.paginator)||Array.isArray(catalog.paginator)&&catalog.paginator.length===0));
    check(Array.isArray(catalog.rows)&&typeof catalog.dom==='string');observed(catalog.capturedAt);
    const count=new RegExp(esc(category.categoryName)+'.{0,100}Содержит услуг:\\s*(\\d+)','s').exec(catalog.dom);check(count&&Number(count[1])===catalog.rows.length&&catalog.rows.length<=total,'OPENING_CATEGORY_BRANCH_COUNT_MISMATCH');
   }
   for(const row of page.rows){
    check(keys(row,['sourceServiceId','name','categoryName','eligibleSourceBranchIds','rawSourceJson'])&&ID.test(row.sourceServiceId??'')&&typeof row.name==='string'&&normalized(row.name)&&row.name!=='Все услуги'&&normalized(row.categoryName)===normalized(category.categoryName)&&idList(row.eligibleSourceBranchIds)&&row.eligibleSourceBranchIds.every(id=>category.sourceBranchIds.includes(id)));
    const net=row.rawSourceJson?.networkRow,branches=row.rawSourceJson?.branchRows;
    check(object(net)&&network.rows.some(value=>same(value,net))&&Array.isArray(net.links)&&net.links.some(link=>link.href===`/group_services/service_edit/624783/${category.sourceCategoryId}/${row.sourceServiceId}`&&normalized(link.text)===normalized(row.name)),'OPENING_CATEGORY_NETWORK_ROW_MISMATCH');
    check(Array.isArray(branches)&&branches.length===row.eligibleSourceBranchIds.length&&sameSet(branches.map(b=>b?.sourceBranchId),row.eligibleSourceBranchIds));
    for(const branch of branches){
     const value=branch.row,catalog=catalogs.find(c=>c.sourceBranchId===branch.sourceBranchId);
     check(branch.url===`https://yclients.ru/settings/service_categories/${branch.sourceBranchId}/`&&object(value)&&value.href===`/settings/services_edit/basic/${branch.sourceBranchId}/${category.sourceCategoryId}/${row.sourceServiceId}`&&normalized(value.name)===normalized(row.name)&&typeof value.html==='string'&&value.html.includes('class="service-table-row"')&&value.html.includes(`data-locator="service_item_${row.sourceServiceId}"`)&&catalog.rows.some(observed=>same(observed,value)),'OPENING_CATEGORY_BRANCH_ROW_MISMATCH');observed(branch.capturedAt);
    }
    members.push({sourceServiceId:row.sourceServiceId,name:row.name,eligibleSourceBranchIds:row.eligibleSourceBranchIds});
   }
  }
  check(category.pages.every((page,index)=>page.page===index+1)&&seenPages.size===Math.ceil(total/size)&&members.length===total&&new Set(members.map(m=>m.sourceServiceId)).size===total);
  for(const page of category.pages)for(const catalog of page.rawSourceJson.branchCatalogs){
   const ids=catalog.rows.map(row=>{const prefix=`/settings/services_edit/basic/${catalog.sourceBranchId}/${category.sourceCategoryId}/`;check(typeof row.href==='string'&&row.href.startsWith(prefix)&&ID.test(row.href.slice(prefix.length)));return row.href.slice(prefix.length);});
   check(new Set(ids).size===ids.length&&sameSet(ids,members.filter(m=>m.eligibleSourceBranchIds.includes(catalog.sourceBranchId)).map(m=>m.sourceServiceId)),'OPENING_CATEGORY_BRANCH_MEMBERSHIP_MISMATCH');
  }
  members.sort((a,b)=>BigInt(a.sourceServiceId)<BigInt(b.sourceServiceId)?-1:1);
  result.set(normalized(category.categoryName),{sourceCategoryId:category.sourceCategoryId,categoryName:category.categoryName,sourceBranchIds:category.sourceBranchIds,members});
 }
 return result;
}

export function expandRenderedServices(rendered,packetProof,sourceAsOf,selected,catalog,external,networkId){
 const wildcard=rendered.renderedServices.some(service=>service.name==='Все услуги');
 if(!wildcard)return null;
 const categories=renderedCategoryCatalog(packetProof,sourceAsOf),byBranch=Object.fromEntries(selected.map(branch=>[branch.recordID,[]])),services=[],selections=[];
 for(const service of rendered.renderedServices){
  if(service.name!=='Все услуги'){
   const matches=catalog.filter(row=>normalized(row.name)===normalized(service.name)&&normalized(row.category)===normalized(service.categoryName));fail(matches.length===1,'OPENING_SERVICE_NAME_CATEGORY_MISMATCH',409);
   services.push(matches[0].recordID);for(const array of Object.values(byBranch))array.push(matches[0].recordID);continue;
  }
  const proof=categories.get(normalized(service.categoryName));fail(proof&&selected.every(branch=>proof.sourceBranchIds.includes(branch.code.slice(3))),'OPENING_CATEGORY_BRANCH_SCOPE_MISMATCH',409);
  const eligible=proof.members.filter(member=>selected.some(branch=>member.eligibleSourceBranchIds.includes(branch.code.slice(3)))),targets=new Map();
  for(const member of eligible){
   const links=external.filter(link=>link.network_id===networkId&&link.source_system==='yclients'&&link.entity_kind==='services'&&link.target_module==='services'&&link.external_id===member.sourceServiceId&&!link.deletedAt&&!link.deleted_at);
   const matches=catalog.filter(row=>normalized(row.name)===normalized(member.name)&&normalized(row.category)===normalized(proof.categoryName));
   fail(links.length===1&&matches.length===1&&links[0].target_record_id===matches[0].recordID,'OPENING_CATEGORY_NATIVE_MAPPING_MISMATCH',409);targets.set(member.sourceServiceId,matches[0].recordID);
  }
  fail(new Set(targets.values()).size===targets.size,'OPENING_CATEGORY_NATIVE_MAPPING_MISMATCH',409);
  const matrix={};for(const branch of selected){const sourceId=branch.code.slice(3),members=proof.members.filter(member=>member.eligibleSourceBranchIds.includes(sourceId));fail(members.length>0,'OPENING_CATEGORY_BRANCH_SCOPE_MISMATCH',409);matrix[sourceId]=members.map(member=>member.sourceServiceId);byBranch[branch.recordID].push(...members.map(member=>targets.get(member.sourceServiceId)));}
  const native=eligible.map(member=>targets.get(member.sourceServiceId));services.push(...native);
  selections.push({categoryName:service.categoryName,sourceCategoryId:proof.sourceCategoryId,selector:'Все услуги',sourceServiceIds:proof.members.map(member=>member.sourceServiceId),targetServiceIds:native,sourceEligibleIdsByBranch:matrix});
 }
 fail(new Set(services).size===services.length,'OPENING_RULE_SERVICE_PROOF_INVALID',409);
 fail(same(rendered.categorySelections,selections)&&sameSet(rendered.pools[0].allowedServiceIds,services)&&same(rendered.pools[0].allowedServiceIdsByBranch,byBranch),'OPENING_CATEGORY_SUBMITTED_RIGHTS_MISMATCH',409);
 return{categorySelections:selections,allowedServiceIdsByBranch:byBranch};
}

/** Rendered-rule shape must be supplied by the source collector, not guessed. */
export function validateRenderedOpeningRule(entry){
 const rule=entry?.validatedRule;
 fail(object(entry)&&ID.test(entry.sourceTypeId??'')&&typeof entry.url==='string'&&/^https:\/\/yclients\.ru\//.test(entry.url)&&new URL(entry.url).pathname.split('/').filter(Boolean).at(-1)===entry.sourceTypeId&&instant(entry.capturedAt)&&typeof entry.title==='string'&&object(rule),'OPENING_RULE_EVIDENCE_INVALID');
 fail(idList(rule.allowedBranchIds)&&rule.allowedBranchIds.length>0&&['sale','first_use'].includes(rule.expiryMode)&&['shared_pool','separate_pools'].includes(rule.balanceMode)&&Array.isArray(rule.pools)&&rule.pools.every(p=>typeof p.poolKey==='string'&&idList(p.allowedServiceIds)&&p.allowedServiceIds.length>0),'OPENING_VALIDATED_RULE_INVALID');
 const core=canonicalRenderedOpeningRule(entry);
 const titles=core.controls.filter(x=>x.locator==='input_title');
 fail(titles.length===1&&titles[0].value===entry.title,'OPENING_RULE_TITLE_MISMATCH');
 const common=core.controls.filter(x=>x.locator==='input_united_balance_services_count'),split=core.controls.filter(x=>/^input_count_[1-9][0-9]*$/.test(x.locator??''));
 fail(rule.pools.length===1&&rule.pools[0].poolKey==='p0'&&(core.balanceMode==='Ограниченное'&&rule.balanceMode==='shared_pool'&&common.length===1&&split.length===0||core.balanceMode==='Разбить по услугам'&&rule.balanceMode==='separate_pools'&&common.length===0&&split.length===1&&rule.pools[0].allowedServiceIds.length===1),'OPENING_RULE_BALANCE_MODE_UNSUPPORTED');
 const selectors=core.controls.filter(x=>x.tag==='SELECT'&&x.type==='select-multiple'&&Array.isArray(x.selectedOptions));
 fail(selectors.length===1&&selectors[0].selectedOptions.length>0&&selectors[0].selectedOptions.every(x=>ID.test(x.value??'')),'OPENING_RULE_BRANCH_PROOF_INVALID');
 const branchTenants=selectors[0].selectedOptions.map(x=>x.value);fail(new Set(branchTenants).size===branchTenants.length,'OPENING_RULE_BRANCH_PROOF_INVALID');
 const periods=core.period,days=periods.length===1?Number(periods[0].locator.slice('chip_period_'.length)):null;
 if(['custom_days','custom_months'].includes(core.sourceDuration?.kind))fail(Array.isArray(entry.chips)||Array.isArray(entry.rawRenderedRule?.chips),'OPENING_RULE_CUSTOM_DAYS_PROOF_REQUIRED');
 if(core.sourceDuration)fail(same(rule.sourceDuration,core.sourceDuration)&&(core.sourceDuration.kind==='custom_days'?rule.validityDays===Number(core.sourceDuration.value):rule.validityDays===undefined),'OPENING_RULE_PERIOD_MISMATCH');
 else fail(Number.isSafeInteger(days)&&days>0&&rule.validityDays===days&&rule.sourceDuration===undefined,'OPENING_RULE_PERIOD_MISMATCH');
 const activation=core.roles.filter(x=>x.role==='radio'&&x.checked==='true');
 fail(activation.length===1&&(activation[0].text==='При первом посещении'&&rule.expiryMode==='first_use'||activation[0].text==='При продаже'&&rule.expiryMode==='sale'),'OPENING_RULE_ACTIVATION_UNSUPPORTED');
 const auto=core.roles.filter(x=>x.role==='checkbox'&&x.locator==='checkbox_auto_activate_enabled');
 fail(auto.length===1||auto.length===0&&rule.expiryMode==='sale','OPENING_RULE_AUTOACTIVATION_UNSUPPORTED');
 const services=[];let category=null;
 for(const control of core.controls){if(control.locator==='select_category')category=control.value;if(control.locator==='select_service'){fail(typeof category==='string'&&category&&typeof control.value==='string'&&control.value,'OPENING_RULE_SERVICE_PROOF_INVALID');services.push({name:control.value,categoryName:category});}}
 fail(services.length>0&&(services.some(s=>s.name==='Все услуги')||services.length===rule.pools[0].allowedServiceIds.length)&&new Set(services.map(x=>`${normalized(x.categoryName)}:${normalized(x.name)}`)).size===services.length,'OPENING_RULE_SERVICE_PROOF_INVALID');
 const wildcards=services.filter(s=>s.name==='Все услуги');
 if(wildcards.length){fail(rule.balanceMode==='shared_pool'&&Array.isArray(rule.categorySelections)&&rule.categorySelections.length===wildcards.length&&rule.categorySelections.every((c,i)=>c.selector==='Все услуги'&&c.categoryName===wildcards[i].categoryName)&&object(rule.pools[0].allowedServiceIdsByBranch),'OPENING_CATEGORY_PROOF_REQUIRED');}
 else fail(rule.categorySelections===undefined,'OPENING_CATEGORY_PROOF_INVALID');
 return{...rule,autoActivate:auto[0]?.checked==='true',renderedBranchTenants:branchTenants,renderedServices:services,renderedRule:core};
}
function rowProof(row,evidence){
 const d=row?.data;fail(row?.module===OPENING_MODULE&&object(d)&&ID.test(d.sourceInstanceId??'')&&row.externalId===d.sourceInstanceId&&d.sourceKey===`yclients:624783:package:${d.sourceInstanceId}`&&d.sourceFileSha256===SOURCE_OPENING_SHA256&&ID.test(d.branchId??'')&&instant(d.capturedAt),'OPENING_ROW_INVALID');
 const source=evidence.instances.get(d.sourceInstanceId);
 fail(source&&same(d.rawSourceJson,source.raw)&&instant(d.capturedAt)===instant(source.capturedAt)&&d.number===source.raw.cells[0]&&d.title===source.raw.cells[1]&&d.statusRaw===source.raw.cells[3],'OPENING_SOURCE_ROW_MISMATCH',409);
 fail(['Выпущен','Активирован','Активирован (Заморожен)','Заморожен','Баланс исчерпан','Просрочен'].includes(d.statusRaw),'OPENING_SOURCE_STATUS_UNKNOWN');
 const actualPools=sourcePools(source.raw.cells[2]);
 fail(Array.isArray(d.pools)&&d.pools.length===actualPools.length&&new Set(d.pools.map(p=>p.poolKey)).size===d.pools.length,'OPENING_POOL_MISMATCH');
 for(const [i,pool]of d.pools.entries())fail(object(pool)&&pool.poolKey===actualPools[i].poolKey&&typeof pool.remainingQuantity==='string'&&/^\d+\.\d{4}$/.test(pool.remainingQuantity)&&openingQuantity(pool.remainingQuantity)===actualPools[i].quantity&&idList(pool.allowedServiceIds),'OPENING_POOL_MISMATCH');
 fail(object(d.rules)&&typeof d.rules.rulesVerified==='boolean'&&['fixed','first_use','unresolved'].includes(d.rules.expiryMode)&&idList(d.rules.allowedBranchIds),'OPENING_RULES_INVALID');
 let ruleEntry=null,categoryServiceProof=null;
 if(d.rules.rulesVerified){
  fail(HASH.test(d.rules.proofFileSha256??''),'OPENING_RULE_ATTACHMENT_REQUIRED');
  const packet=evidence.documents.get(d.rules.proofFileSha256);
  fail(packet?.sourceSystem==='yclients'&&packet.sourceTenant==='624783'&&Array.isArray(packet.rules)&&Array.isArray(packet.instanceTypes),'OPENING_RULE_ATTACHMENT_REQUIRED');
  const proven=provenInstanceTypes(packet,evidence.instances);
  const memberships=packet.instanceTypes.filter(x=>x.sourceInstanceId===d.sourceInstanceId),matches=packet.rules.filter(x=>x.sourceTypeId===d.rules.sourceTypeId);
  fail(memberships.length===1&&memberships[0].sourceTypeId===d.rules.sourceTypeId&&proven.get(d.sourceInstanceId)===d.rules.sourceTypeId&&matches.length===1,'OPENING_RULE_TYPE_MISMATCH');
  categoryServiceProof=packet.categoryServiceProof;ruleEntry=matches[0];const validated=validateRenderedOpeningRule(ruleEntry);
  fail(normalized(d.title)===normalized(ruleEntry.title),'OPENING_INSTANCE_TITLE_MISMATCH');
  if(validated.balanceMode==='separate_pools')fail(actualPools.length===1&&validated.renderedServices.length===1&&normalized(actualPools[0].label)===normalized(validated.renderedServices[0].name),'OPENING_SPLIT_SERVICE_BALANCE_MISMATCH');
  fail(sameSet(validated.allowedBranchIds,d.rules.allowedBranchIds)&&(validated.expiryMode===d.rules.expiryMode||['fixed','unresolved'].includes(d.rules.expiryMode))&&validated.validityDays===d.rules.validityDays&&same(validated.pools,d.pools.map(p=>({poolKey:p.poolKey,allowedServiceIds:p.allowedServiceIds,...(p.allowedServiceIdsByBranch?{allowedServiceIdsByBranch:p.allowedServiceIdsByBranch}:{})}))),'OPENING_RULE_PACKET_MISMATCH');
  fail(d.rules.sourceDuration===undefined||same(d.rules.sourceDuration,validated.sourceDuration),'OPENING_RULE_PACKET_MISMATCH');
  fail(d.rules.expiryMode!=='first_use'||((!validated.sourceDuration||validated.sourceDuration.kind==='custom_days')&&Number.isSafeInteger(validated.validityDays)||validated.sourceDuration?.kind==='custom_months'&&same(d.rules.sourceDuration,validated.sourceDuration)),'OPENING_FIRST_USE_DURATION_UNRESOLVED');
  fail(d.rules.allowedBranchIds.includes(d.branchId),'OPENING_BRANCH_NOT_ALLOWED');
  if(d.rules.expiryMode==='fixed'){
   const expiry=sourceDayExpiry(source.raw.cells[4]);
   fail(expiry&&instant(d.rules.expiresAt)===expiry,'OPENING_EXPIRY_MISMATCH');
  }else{
   fail(d.rules.expiresAt==null&&source.raw.cells[4].trim()==='С момента активации','OPENING_EXPIRY_MISMATCH');
   fail(d.rules.expiryMode!=='first_use'||d.statusRaw==='Выпущен'&&!validated.autoActivate,'OPENING_EXISTING_ACTIVATION_UNRESOLVED');
  }
 }
 return{row,d,source,owner:sourceOwner(source.raw),ruleEntry,categoryServiceProof,ownerAliases:evidence.ownerAliases};
}

async function lockProofState(tx,proofs){
 const contactKeys=[...new Set(proofs.flatMap(p=>[p.owner.phone&&`contact:${tx.networkId}:phone:+${p.owner.phone}`,p.owner.email&&`contact:${tx.networkId}:email:${p.owner.email}`]).filter(Boolean))].sort();
 for(const key of contactKeys)await tx.lock(key);
 for(const id of [...new Set(proofs.map(p=>p.d.ownerProof?.clientId).filter(Boolean))].sort())await tx.lock(`client:${tx.networkId}:${id}`);
 const tables=[...new Set(['networks','branches','clients','client_contacts','services','external_ids','source_package_snapshots','client_products'].map(handle=>tx.module(handle).table))].sort();
 // Native writes ignore advisory locks; block their proof changes as well.
 // SHARE ROW EXCLUSIVE permits our INSERTs without a SHARE lock upgrade.
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
}
function indexes(clients,contacts){
 const byId=new Map(clients.map(x=>[x.recordID,x])),phones=new Map(),emails=new Map(),names=new Map();
 const add=(map,key,id)=>{if(key){const values=map.get(key)??new Set();values.add(id);map.set(key,values);}};
 for(const c of contacts)if(active(c.active)&&byId.has(c.client_id)){if(c.kind==='phone')add(phones,phone(c.normalized_value),c.client_id);if(c.kind==='email')add(emails,email(c.normalized_value),c.client_id);}
 for(const c of clients){const name=crmName(c.full_name);if(fullName(name))add(names,openingNameTokens(name).join(' '),c.recordID);}
 return{byId,phones,emails,names,contacts};
}
function ownerState(p,index){
 const o=p.owner,proof=p.d.ownerProof;let method=null,candidates=new Set(),contact=null;
 if(!proof)return null;
 if(o.phone){candidates=index.phones.get(o.phone)??new Set();fail(candidates.size<=1,'OPENING_OWNER_PHONE_AMBIGUOUS',409);if(candidates.size)method='phone_unique_active';}
 if(!candidates.size&&o.email){candidates=index.emails.get(o.email)??new Set();fail(candidates.size<=1,'OPENING_OWNER_EMAIL_AMBIGUOUS',409);if(candidates.size)method='email_unique_active';}
 if(!candidates.size&&fullName(o.fullName)){candidates=index.names.get(openingNameTokens(o.fullName).join(' '))??new Set();fail(candidates.size<=1,'OPENING_OWNER_NAME_AMBIGUOUS',409);if(candidates.size)method='full_name_exact';}
 fail(object(proof)&&ID.test(proof.clientId??'')&&proof.method===method&&candidates.size===1&&candidates.has(proof.clientId)&&proof.fullName===o.fullName,'OPENING_OWNER_CHANGED',409);
 const client=index.byId.get(proof.clientId);fail(Number.isSafeInteger(proof.clientRevision)&&proof.clientRevision===client.revision,'OPENING_OWNER_REVISION_CHANGED',409);
 if(method!=='full_name_exact'){
  const kind=method==='phone_unique_active'?'phone':'email',value=kind==='phone'?o.phone:o.email;
  fail(proof[kind==='phone'?'normalizedPhone':'normalizedEmail']===value,'OPENING_OWNER_CONTACT_CHANGED',409);
  contact=index.contacts.find(c=>c.recordID===proof.contactId&&c.client_id===client.recordID&&c.kind===kind&&active(c.active)&&(kind==='phone'?phone(c.normalized_value):email(c.normalized_value))===value);
  fail(contact&&Number.isSafeInteger(proof.contactRevision)&&contact.revision===proof.contactRevision,'OPENING_OWNER_CONTACT_REVISION_CHANGED',409);
 }
 const targetName=crmName(client.full_name);let aliasSource;
 // Native identity and both revisions above remain authoritative. A supplied
 // claim is verified even when no raw name conflict needs an exception.
 if(proof.aliasSource!==undefined)aliasSource=verifySourceOwnerAliasClaim(proof.aliasSource,{aliases:p.ownerAliases,sourcePhone:o.phone,targetFullName:client.full_name,method});
 if(fullName(o.fullName)&&fullName(targetName)){
  const remaining=[...openingNameTokens(targetName)];let conflict=false;
  for(const token of openingNameTokens(o.fullName)){const i=remaining.indexOf(token);if(i<0){conflict=true;break;}remaining.splice(i,1);}
  fail(!conflict||method==='phone_unique_active'&&aliasSource,'OPENING_OWNER_NAME_CONFLICT',409);
 }
 return{clientId:client.recordID,clientRevision:client.revision,method,policyVersion:OWNER_POLICY_VERSION,contactId:contact?.recordID??null,contactRevision:contact?.revision??null,...(aliasSource?{aliasSource}:{})};
}
const snapshotFields=(p,owner,rules=p.d.rules)=>({client_id:owner?.clientId??null,branch_id:p.d.branchId,source_system:'yclients',source_tenant:'624783',source_instance_id:p.d.sourceInstanceId,source_key:p.d.sourceKey,source_file_sha256:SOURCE_OPENING_SHA256,captured_at:p.d.capturedAt,number:p.d.number,title:p.d.title,status:p.d.statusRaw,balance_json:p.d.pools.map(pool=>({poolKey:pool.poolKey,opening_quantity:pool.remainingQuantity,allowed_service_ids:pool.allowedServiceIds,...(pool.allowedServiceIdsByBranch?{allowed_service_ids_by_branch:pool.allowedServiceIdsByBranch}:{})})),link_status:owner?'matched':'unmatched',rules_json:{...rules,ownerMatching:owner},raw_source_json:p.d.rawSourceJson});

async function inspect(tx,actor,proofs){
 const clients=(await tx.list('clients',{limit:100000})).filter(c=>c.network_id===tx.networkId&&active(c.active)&&!c.merged_into_id);
 const contacts=(await tx.list('client_contacts',{limit:100000})).filter(c=>c.network_id===tx.networkId),index=indexes(clients,contacts);
 fail(clients.length<100000&&contacts.length<100000,'OPENING_IDENTITY_INDEX_LIMIT');
 const catalog=(await tx.list('services',{limit:100000})).filter(s=>s.network_id===tx.networkId&&active(s.active));fail(catalog.length<100000,'OPENING_SERVICE_INDEX_LIMIT');
 const branchIndex=await tx.list('branches',{limit:100000});fail(branchIndex.length<100000,'OPENING_BRANCH_INDEX_LIMIT');
 const nativeBranches=branchIndex.filter(b=>b.network_id===tx.networkId&&active(b.active)&&/^YC-[1-9][0-9]*$/.test(b.code??''));
 const external=await tx.list('external_ids',{where:{source_system:'yclients',entity_kind:'services'},limit:100000});fail(external.length<100000,'OPENING_SERVICE_INDEX_LIMIT');
 const state=[],issues=[],seen=new Set();
 for(const [row,p]of proofs.entries())try{
  fail(!seen.has(p.d.sourceInstanceId),'OPENING_DUPLICATE_INSTANCE');seen.add(p.d.sourceInstanceId);
  const branch=await tx.get('branches',p.d.branchId,{lock:'share'});requireBranch(actor,branch.recordID);fail(branch.network_id===tx.networkId&&active(branch.active),'OPENING_BRANCH_INACTIVE',409);
  // Sold-branch text is pinned in the raw row; require its source code mapping.
  const sourceBranch=normalized(p.source.raw.cells[6]);
  const branches=Object.entries({'дзержинский':'1039752','ворошиловский':'641454','кировский':'705004','красноармейский':'710247'}).filter(([label])=>sourceBranch.includes(label));
  const branchTenant=branches.length===1?branches[0][1]:null;
  fail(branchTenant&&branch.code===`YC-${branchTenant}`,'OPENING_SOURCE_BRANCH_MISMATCH',409);
  const rendered=p.ruleEntry?validateRenderedOpeningRule(p.ruleEntry):null;
  let effectiveRules=p.d.rules,branchIds=p.d.rules.allowedBranchIds;
  if(rendered){
   // Discover every active target YC branch, not just the packet's claimed IDs.
   // Unmapped source selections are evidence, never substitute grants.
   const selected=nativeBranches.filter(b=>rendered.renderedBranchTenants.includes(b.code.slice(3)));
   fail(new Set(selected.map(b=>b.code)).size===selected.length,'OPENING_RULE_BRANCH_MAPPING_AMBIGUOUS',409);
   fail(sameSet(selected.map(b=>b.recordID),branchIds),'OPENING_RULE_BRANCH_MAPPING_MISMATCH',409);
   const unmapped=rendered.renderedBranchTenants.filter(id=>!selected.some(b=>b.code===`YC-${id}`));
   fail(rendered.unmappedSourceBranchIds===undefined||sameSet(rendered.unmappedSourceBranchIds,unmapped),'OPENING_RULE_BRANCH_MAPPING_MISMATCH',409);
   const category=expandRenderedServices(rendered,p.categoryServiceProof,p.d.capturedAt,selected,catalog,external,tx.networkId);
   if(category){fail(p.d.rules.categorySelections===undefined||same(p.d.rules.categorySelections,category.categorySelections),'OPENING_RULE_PACKET_MISMATCH',409);}
   const metadata={...(category?{categorySelections:category.categorySelections}:{}),sourceBranchIds:rendered.renderedBranchTenants,unmappedSourceBranchIds:unmapped,renderedRule:rendered.renderedRule,...(rendered.sourceDuration?{sourceDuration:rendered.sourceDuration}:{})};
   for(const key of ['sourceBranchIds','unmappedSourceBranchIds','renderedRule'])fail(p.d.rules[key]===undefined||same(p.d.rules[key],metadata[key]),'OPENING_RULE_PACKET_MISMATCH',409);
   effectiveRules={...p.d.rules,...metadata};
  }
  const branchState=[];for(const id of [...branchIds].sort()){const allowed=await tx.get('branches',id,{lock:'share'});fail(allowed.network_id===tx.networkId&&active(allowed.active),'OPENING_ALLOWED_BRANCH_INACTIVE',409);branchState.push({id,revision:allowed.revision,sourceTenant:allowed.code?.replace(/^YC-/, '')});}
  const serviceState=[];for(const id of [...new Set(p.d.pools.flatMap(x=>x.allowedServiceIds))].sort()){
   const service=await tx.get('services',id,{lock:'share'});fail(service.network_id===tx.networkId&&active(service.active),'OPENING_SERVICE_INACTIVE',409);
   if(rendered&&!rendered.categorySelections){const sourceService=rendered.renderedServices.find(x=>normalized(service.name)===normalized(x.name)&&normalized(service.category)===normalized(x.categoryName));fail(sourceService&&catalog.filter(x=>normalized(x.name)===normalized(sourceService.name)&&normalized(x.category)===normalized(sourceService.categoryName)).length===1,'OPENING_SERVICE_NAME_CATEGORY_MISMATCH',409);serviceState.push({id,revision:service.revision});}
   else serviceState.push({id,revision:service.revision});
  }
  const owner=ownerState(p,index),fields=snapshotFields(p,owner,effectiveRules);
  const links=await tx.list('external_ids',{where:{source_system:'yclients',source_tenant:'624783',entity_kind:'source_package_snapshots',external_id:p.d.sourceInstanceId},limit:3});
  fail(links.length<=1,'OPENING_EXTERNAL_MAPPING_COLLISION',409);
  if(links.length){
   const link=links[0],old=link.target_module==='source_package_snapshots'?await tx.get('source_package_snapshots',link.target_record_id,{lock:'share',optional:true}):null;
   fail(old&&old.network_id===tx.networkId,'OPENING_EXTERNAL_MAPPING_COLLISION',409);
   fail(instant(old.captured_at)<=instant(p.d.capturedAt),'OPENING_STALE_SOURCE',409);
   fail(Object.entries(fields).every(([k,v])=>{
    if(k!=='rules_json')return same(old[k]??null,v??null);
    // The snapshot keeps original proof revisions. Current proof revisions are
    // rechecked above and belong in preview state, not immutable source equality.
    const {ownerMatching:previousOwner,...previousRules}=old.rules_json??{};
    const {ownerMatching:currentOwner,...currentRules}=v;
    return same(previousRules,currentRules)&&previousOwner?.clientId===currentOwner?.clientId&&previousOwner?.method===currentOwner?.method&&previousOwner?.policyVersion===currentOwner?.policyVersion&&same(previousOwner?.aliasSource,currentOwner?.aliasSource);
   }),'OPENING_SOURCE_COLLISION',409);
   const products=await tx.list('client_products',{where:{source_snapshot_id:old.recordID},limit:3});fail(products.length<=1,'OPENING_PRODUCT_COLLISION',409);
   // Product revisions and local balances are intentionally not part of source equality.
   state.push({kind:'mapped',sourceId:old.recordID,sourceRevision:old.revision,mappingId:link.recordID,mappingRevision:link.revision,owner,branchRevision:branch.revision,branchState,serviceState});
  }else{
   const collision=await tx.list('source_package_snapshots',{where:{source_tenant:'624783',source_instance_id:p.d.sourceInstanceId},limit:2});fail(!collision.length,'OPENING_NATURAL_COLLISION',409);
   const productReady=!!owner&&p.d.rules.rulesVerified&&p.d.pools.length>0&&p.d.pools.every(x=>x.allowedServiceIds.length>0);
   state.push({kind:'new',owner,productReady,effectiveRules,branchRevision:branch.revision,branchState,serviceState});
  }
 }catch(e){issues.push({row,code:e.code??'OPENING_INVALID_RECORD'});state.push(null);}
 return{state,issues};
}

/** WF-27 opening path creates entitlement facts, never financial transactions. */
export async function importSourceOpenings(tx,actor,r,{files,loadEvidence=loadOpeningEvidence}={}){
 fail(r.networkId===tx.networkId&&actor.networkId===tx.networkId&&r.sourceSystem==='yclients'&&r.sourceTenant==='624783'&&r.mappingVersion===OPENING_MAPPING_VERSION&&['preview','apply'].includes(r.mode)&&Array.isArray(r.records)&&r.records.length>0&&r.records.length<=100&&Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&new Set(r.sourceFileIds).size===r.sourceFileIds.length&&r.sourceFileIds.every(id=>ID.test(id)&&HASH.test(r.checksums?.[id]??'')),'OPENING_REQUEST_INVALID');
 fail(actor.superuser===true&&allBranches(actor),'ROLE_FORBIDDEN',403);
 fail(ID.test(tx.operationId??''),'OPENING_OPERATION_REQUIRED');
 const evidence=await loadEvidence(r,{files}),proofs=r.records.map(row=>rowProof(row,evidence));
 await tx.lock(`import:${tx.networkId}:yclients:624783`);await lockProofState(tx,proofs);
 const network=await tx.get('networks',tx.networkId,{lock:'share',scope:false});fail(network?.recordID===tx.networkId&&active(network.active),'OPENING_NETWORK_INACTIVE',409);
 const {state,issues}=await inspect(tx,actor,proofs),skipped=state.filter(x=>x?.kind==='mapped').length;
 const counts={[OPENING_MODULE]:proofs.length,products:state.filter(x=>x?.kind==='new'&&x.productReady).length,unmatched:state.filter(x=>x?.kind==='new'&&!x.owner).length};
 const previewHash=digest({networkId:tx.networkId,networkRevision:network.revision,sourceSystem:r.sourceSystem,sourceTenant:r.sourceTenant,sourceFileIds:r.sourceFileIds,checksums:r.checksums,mappingVersion:r.mappingVersion,records:r.records,state});
 if(r.mode==='preview')return{run:null,previewHash,issues,counts,inserted:0,skipped,supportedModules:[OPENING_MODULE]};
 fail(r.confirm===true&&typeof r.backupReference==='string'&&r.backupReference.trim()&&HASH.test(r.previewHash??''),'IMPORT_APPROVAL_REQUIRED');
 fail(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED',409);requireThat(!issues.length,'IMPORT_HAS_ISSUES','Исправьте ошибки начальных остатков',422,{issues});
 const now=new Date().toISOString(),run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',counts_json:{...counts,skipped},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
 let inserted=0,productsCreated=0,unitsCreated=0;
 for(const [i,p]of proofs.entries()){
  const observed=state[i];if(observed.kind==='mapped')continue;
  const snapshot=await tx.create('source_package_snapshots',{...snapshotFields(p,observed.owner,observed.effectiveRules),import_run_id:run.recordID,operation_id:tx.operationId},{audit:true});
  await tx.create('external_ids',{source_system:'yclients',source_tenant:'624783',entity_kind:'source_package_snapshots',external_id:p.d.sourceInstanceId,target_module:'source_package_snapshots',target_record_id:snapshot.recordID,import_run_id:run.recordID},{audit:true});
  if(observed.productReady){
   const status=p.d.statusRaw,state=status==='Просрочен'?'expired':status==='Баланс исчерпан'?'exhausted':status.includes('Заморожен')?'frozen':p.d.rules.expiryMode==='unresolved'?'pending_source':'active';
   const product=await tx.create('client_products',{source_snapshot_id:snapshot.recordID,client_id:observed.owner.clientId,branch_id:p.d.branchId,kind:'package',name_snapshot:p.d.title,code:p.d.number,issued_at:p.d.capturedAt,expires_at:p.d.rules.expiresAt??null,allowed_branch_ids:p.d.rules.allowedBranchIds,configuration_snapshot_json:{origin:'yclients_opening_v1',sourceOpening:{sourceKey:p.d.sourceKey,asOf:p.d.capturedAt,financialBasis:'unresolved'},rules:observed.effectiveRules},state,operation_id:tx.operationId},{audit:true});
   productsCreated++;await verifySourceOpeningProduct(tx,product);
   for(const pool of p.d.pools){
    const unit=await tx.create('client_product_units',{client_product_id:product.recordID,unit_kind:'procedure',source_pool_key:pool.poolKey,issued_quantity:pool.remainingQuantity,remaining_quantity:pool.remainingQuantity},{audit:true});unitsCreated++;await verifySourceOpeningProduct(tx,product,unit);
    if(openingQuantity(pool.remainingQuantity)>0n)await tx.create('product_movements',{unit_id:unit.recordID,kind:'issue',quantity:pool.remainingQuantity,occurred_at:p.d.capturedAt,operation_id:tx.operationId},{audit:true});
   }
  }
  inserted++;
 }
 return{run,previewHash,issues:[],counts,inserted,skipped,productsCreated,unitsCreated,supportedModules:[OPENING_MODULE]};
}
