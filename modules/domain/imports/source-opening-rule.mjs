import {requireThat} from '../errors.mjs';

const ID=/^[1-9][0-9]*$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'?value.normalize('NFKC').trim().replace(/\s+/g,' '):null;
const emptyConditions='Время действия\nПо умолчанию абонемент действует в любой день и в любое время. Вы можете это изменить. Например, разрешить только вечерние посещения\nДобавить условие';
const unitTokens=new Set(['д.','мес.','г.']);
const balanceLabels=new Set(['Ограниченное','Безлимитное','Разбить по услугам']);
const activationLabels=new Set(['При продаже','При первом посещении','С конкретной даты']);
const checkboxLocators=new Set(['checkbox_custom_period','checkbox_allow_freeze','checkbox_auto_activate_enabled','checkbox_allow_abonement_sale_without_code','checkbox_select_all_salons','checkbox_is_unlimited_freeze_period','checkbox_online_booking_when_frozen']);
const valueLocators=new Set(['input_title','input_united_balance_services_count','select_category','select_service','input_period_of_use','input_freeze_limit']);
const presentationLocators=new Set(['input_cost','input_online_sale_price','input_online_sale_title','y-core-card-select','y-core-toggle']);
const topKeys=new Set(['sourceTenant','sourceTypeId','url','capturedAt','title','balanceMode','conditionsRaw','controls','roles','period','services','bodyText','unsupportedPeriodUnits','sourceDuration','validatedRule','rawRenderedRule','heading','chips','sections','selectServices','formRawText','periodUnit']);
const richControlKeys=new Set(['ariaChecked','ariaLabel','checked','classes','disabled','labels','locator','renderedSelectText','role','selectedValues','shadowRoles','tag','text','type','value']);
const legacyControlKeys=new Set(['locator','tag','type','value','selectedOptions']);
const fail=(ok,code='OPENING_RULE_RAW_FIELDS_UNSUPPORTED')=>requireThat(ok,code,'Исходное правило абонемента не подтверждено');
const keysAllowed=(value,keys)=>object(value)&&Object.keys(value).every(key=>keys.has(key));
const stable=value=>Array.isArray(value)?value.map(stable):object(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const same=(left,right)=>JSON.stringify(stable(left))===JSON.stringify(stable(right));
const checked=value=>{fail([true,false,'true','false'].includes(value),'OPENING_RULE_CHECKED_INVALID');return String(value);};

function conditions(value,{rich=false}={}){
 fail(typeof value==='string','OPENING_RULE_CONDITIONS_UNSUPPORTED');
 const normalized=text(value);
 fail(rich?normalized===text(emptyConditions):normalized===''||normalized==='Добавить условие'||normalized===text(emptyConditions),'OPENING_RULE_CONDITIONS_UNSUPPORTED');
 return normalized===''?'':'Добавить условие';
}

function roleCore(role,{rich=false}={}){
 fail(object(role)&&['checkbox','radio'].includes(role.role),'OPENING_RULE_ROLE_UNSUPPORTED');
 const label=text(role.text),locator=role.locator??null;
 fail(role.role==='radio'?activationLabels.has(label):checkboxLocators.has(locator),'OPENING_RULE_ROLE_UNSUPPORTED');
 // DIV widgets do not have a native checked property. Its false value is not
 // evidence of an unselected radio/checkbox; ariaChecked is authoritative.
 const state=rich?(role.tag==='INPUT'&&role.ariaChecked==null?role.checked:role.ariaChecked):role.checked;
 return{role:role.role,locator:role.role==='radio'?null:locator,checked:checked(state),text:label??''};
}

function branchCore(selected){
 fail(Array.isArray(selected)&&selected.length>0&&selected.every(row=>keysAllowed(row,new Set(['value','text']))&&typeof row.value==='string'&&ID.test(row.value)),'OPENING_RULE_BRANCH_PROOF_INVALID');
 const ids=selected.map(row=>row.value);fail(new Set(ids).size===ids.length,'OPENING_RULE_BRANCH_PROOF_INVALID');
 return{locator:null,tag:'SELECT',type:'select-multiple',selectedOptions:[...ids].sort().map(value=>({value,text:''}))};
}

function rawUnitEvidence(entry,rich,controls,roles){
 const compactTokens=entry.unsupportedPeriodUnits??entry.sourceDuration?.observedUnitTokens??[];
 fail(Array.isArray(compactTokens)&&compactTokens.every(token=>unitTokens.has(token)),'OPENING_RULE_PERIOD_UNIT_INVALID');
 let sections=[];
 if(rich){
  fail(Array.isArray(entry.sections),'OPENING_RULE_RAW_FIELDS_UNSUPPORTED');
  sections=entry.sections.filter(section=>object(section)&&typeof section.text==='string'&&text(section.text).startsWith('Срок действия '));
  fail(sections.length<=1,'OPENING_RULE_PERIOD_UNIT_INVALID');
 }
 const evidence=entry.periodUnit;
 const section=rich?sections[0]?.text:evidence?.sectionText;
 const tokens=typeof section==='string'?section.split(/\r?\n/).map(line=>line.trim()).filter(line=>unitTokens.has(line)):[...compactTokens];
 if(!rich&&section!==undefined)fail(same(tokens,compactTokens),'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');
 let unit=null;
 if(evidence!=null){
  const values=controls.filter(control=>control.locator==='input_period_of_use');
  fail(keysAllowed(evidence,new Set(['sectionText','selects','value','unitControl']))&&values.length===1&&evidence.value===values[0].value&&tokens.length>0,'OPENING_RULE_PERIOD_UNIT_INVALID');
  const hasSelectors=Object.hasOwn(evidence,'selects')||Object.hasOwn(evidence,'sectionText');
  fail(hasSelectors||evidence.unitControl!==undefined,'OPENING_RULE_PERIOD_UNIT_INVALID');
  const freeze=roles.some(role=>role.locator==='checkbox_allow_freeze'&&role.checked==='true');
  const selectedOptions=(selected,index)=>{
   fail(Array.isArray(selected)&&selected.length<=1,'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');
   for(const option of selected)fail(keysAllowed(option,new Set(['value','text']))&&typeof option.value==='string'&&ID.test(option.value)&&typeof option.text==='string'&&(option.text===''||text(option.text)===tokens[index]),'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');
  };
  if(hasSelectors){
   fail(Array.isArray(evidence.selects)&&typeof evidence.sectionText==='string'&&text(evidence.sectionText).startsWith('Срок действия ')&&(!rich||sections.length===1&&text(evidence.sectionText)===text(sections[0].text)),'OPENING_RULE_PERIOD_UNIT_INVALID');
   fail(evidence.selects.length>0&&evidence.selects.length<=2&&(evidence.selects.length===1||freeze)&&evidence.selects.length<=tokens.length,'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');
   for(const [index,select]of evidence.selects.entries()){
    fail(keysAllowed(select,new Set(['selected','text','renderedValue']))&&typeof select.text==='string'&&(select.renderedValue===undefined||typeof select.renderedValue==='string')&&text(select.text)===tokens[index],'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');selectedOptions(select.selected,index);
   }
  }
  if(evidence.unitControl!==undefined){
   const direct=evidence.unitControl;
   fail(keysAllowed(direct,new Set(['capturedAt','disabled','locator','selected','text']))&&direct.locator==='select_unit_of_period'&&[true,false,'true','false'].includes(direct.disabled)&&typeof direct.capturedAt==='string'&&Number.isFinite(Date.parse(direct.capturedAt))&&Number.isFinite(Date.parse(entry.capturedAt))&&Date.parse(direct.capturedAt)>=Date.parse(entry.capturedAt)&&unitTokens.has(text(direct.text))&&text(direct.text)===tokens[0]&&(!hasSelectors||text(direct.text)===text(evidence.selects[0].text)),'OPENING_RULE_PERIOD_UNIT_CONTRADICTION');
   selectedOptions(direct.selected,0);unit=text(direct.text);
  }
 }
 return{tokens,unit};
}

function derive(entry){
 fail(keysAllowed(entry,topKeys)&&Array.isArray(entry.controls));
 const rich=Object.hasOwn(entry,'chips'),controls=[],roles=[],branches=[];
 if(rich)fail(Array.isArray(entry.chips)&&Array.isArray(entry.selectServices)&&entry.sourceTenant==='624783');
 for(const control of entry.controls){
  fail(keysAllowed(control,rich?richControlKeys:legacyControlKeys));
  const locator=control.locator??null;
  if(rich){
   fail(!control.shadowRoles?.length,'OPENING_RULE_ROLE_UNSUPPORTED');
   if(['checkbox','radio'].includes(control.role)){roles.push(roleCore(control,{rich:true}));continue;}
  }
  if(locator==='select_salon'){
   fail(control.value==null||control.value==='','OPENING_RULE_BRANCH_PROOF_INVALID');
   if(rich)branches.push(branchCore(control.selectedValues));
   continue;
  }
  if(!rich&&control.tag==='SELECT'&&control.type==='select-multiple'){branches.push(branchCore(control.selectedOptions));continue;}
  if(valueLocators.has(locator)||/^input_count_[1-9][0-9]*$/.test(locator??'')){
   fail(typeof control.value==='string','OPENING_RULE_CONTROL_UNSUPPORTED');controls.push({locator,value:control.value});continue;
  }
  // Sale labels/prices and legacy category/display selectors do not grant
  // service rights. Unsupported functional controls still fail closed.
  const legacyDisplay=!locator&&(control.tag==='INPUT'&&control.value===''||control.tag==='SELECT'&&control.type==='select-one'&&['0','2'].includes(control.value));
  fail(presentationLocators.has(locator)||legacyDisplay,'OPENING_RULE_CONTROL_UNSUPPORTED');
 }
 if(!rich){
  fail(Array.isArray(entry.roles)&&entry.roles.every(role=>keysAllowed(role,new Set(['locator','role','checked','text']))));
  roles.push(...entry.roles.map(role=>roleCore(role)));
 }
 fail(branches.length===1,'OPENING_RULE_BRANCH_PROOF_INVALID');controls.push(branches[0]);
 const select=locator=>controls.filter(control=>control.locator===locator);
 const title=select('input_title'),balance=select('input_united_balance_services_count');
 fail(title.length===1&&title[0].value===entry.title,'OPENING_RULE_TITLE_MISMATCH');

 let category=null;const services=[];
 for(const control of controls){
  if(control.locator==='select_category'){fail(control.value.trim().length>0,'OPENING_RULE_SERVICE_PROOF_INVALID');category=control.value;}
  if(control.locator==='select_service'){fail(category&&control.value.trim().length>0,'OPENING_RULE_SERVICE_PROOF_INVALID');services.push({category,name:control.value});}
 }
 const serviceKeys=services.map(service=>`${text(service.category).toLowerCase()}:${text(service.name).toLowerCase()}`);
 fail(services.length>0&&new Set(serviceKeys).size===services.length,'OPENING_RULE_SERVICE_PROOF_INVALID');
 const suppliedServices=rich?entry.selectServices:entry.services;
 if(suppliedServices!==undefined)fail(same(suppliedServices,services.map(service=>service.name)),'OPENING_RULE_SERVICE_PROOF_INVALID');
 const roleKeys=roles.map(role=>`${role.role}:${role.locator??role.text}`);
 fail(new Set(roleKeys).size===roleKeys.length,'OPENING_RULE_ROLE_UNSUPPORTED');
 const selected=roles.filter(role=>role.role==='radio'&&role.checked==='true');
 fail(selected.length===1&&['При продаже','При первом посещении'].includes(selected[0].text),'OPENING_RULE_ACTIVATION_UNSUPPORTED');
 const auto=roles.filter(role=>role.locator==='checkbox_auto_activate_enabled');
 fail(auto.length===1||selected[0].text==='При продаже'&&auto.length===0,'OPENING_RULE_AUTOACTIVATION_UNSUPPORTED');
 let period,balanceMode;
 if(rich){
  fail(entry.chips.every(chip=>keysAllowed(chip,new Set(['active','classes','locator','text']))&&typeof chip.active==='boolean'),'OPENING_RULE_PERIOD_MISMATCH');
  const active=entry.chips.filter(chip=>chip.active),modes=active.filter(chip=>balanceLabels.has(text(chip.text)));
  fail(active.every(chip=>balanceLabels.has(text(chip.text))||/^chip_period_/.test(chip.locator??'')),'OPENING_RULE_PERIOD_MISMATCH');
  fail(modes.length===1,'OPENING_RULE_BALANCE_MODE_UNSUPPORTED');balanceMode=text(modes[0].text);
  period=active.filter(chip=>/^chip_period_/.test(chip.locator??'')).map(chip=>({locator:chip.locator,text:chip.text}));
 }else{
  fail(Array.isArray(entry.period)&&entry.period.every(chip=>keysAllowed(chip,new Set(['locator','text']))),'OPENING_RULE_PERIOD_MISMATCH');
  period=entry.period.map(chip=>({locator:chip.locator,text:chip.text}));balanceMode=entry.balanceMode;
  // Historical compact test fixtures may omit balanceMode; never infer it
  // from validatedRule. The receiving rule verifier owns the balance policy.
  fail(balanceMode===undefined||balanceLabels.has(balanceMode),'OPENING_RULE_BALANCE_MODE_UNSUPPORTED');
 }
 const separateCounts=controls.filter(control=>/^input_count_[1-9][0-9]*$/.test(control.locator??''));
 if(balanceMode==='Разбить по услугам')fail(balance.length===0&&services.length===1&&separateCounts.length===1&&/^[1-9][0-9]*$/.test(separateCounts[0].value),'OPENING_RULE_BALANCE_MODE_UNSUPPORTED');
 else fail(balance.length===1&&/^\d+$/.test(balance[0].value)&&separateCounts.length===0,'OPENING_RULE_BALANCE_MODE_UNSUPPORTED');
 const custom=roles.some(role=>role.locator==='checkbox_custom_period'&&role.checked==='true');
 const duration=select('input_period_of_use'),{tokens,unit}=rawUnitEvidence(entry,rich,controls,roles);let sourceDuration;
 if(custom){
  fail(period.length===0&&duration.length===1&&/^[1-9][0-9]*$/.test(duration[0].value),'OPENING_RULE_PERIOD_MISMATCH');
  sourceDuration={kind:unit==='д.'?'custom_days':unit==='мес.'?'custom_months':'custom_unresolved',value:duration[0].value,observedUnitTokens:tokens};
  if(unit==='д.')fail(Number.isSafeInteger(Number(duration[0].value)),'OPENING_RULE_PERIOD_MISMATCH');
  if(unit==='мес.')fail(Number(duration[0].value)>=1&&Number(duration[0].value)<=99,'OPENING_RULE_PERIOD_MISMATCH');
 }else{
  fail(duration.length===0&&period.length===1,'OPENING_RULE_PERIOD_MISMATCH');
  const match=/^chip_period_([1-9][0-9]*)$/.exec(period[0].locator??''),days=Number(match?.[1]);
  fail(match&&Number.isSafeInteger(days)&&period[0].text===`${days} дней`,'OPENING_RULE_PERIOD_MISMATCH');
 }
 if(entry.sourceDuration!==undefined)fail(same(entry.sourceDuration,sourceDuration),'OPENING_RULE_RAW_CORE_MISMATCH');
 if(entry.validatedRule?.sourceDuration!==undefined)fail(same(entry.validatedRule.sourceDuration,sourceDuration),'OPENING_RULE_RAW_CORE_MISMATCH');
 return{controls,roles:roles.sort((a,b)=>{const left=`${a.role}:${a.locator??a.text}`,right=`${b.role}:${b.locator??b.text}`;return left<right?-1:left>right?1:0;}),period,balanceMode,conditionsRaw:conditions(entry.conditionsRaw,{rich}),...(sourceDuration?{sourceDuration}:{})};
}

/** Derive raw DOM evidence independently; supplied compact fields cannot grant rights. */
export function canonicalRenderedOpeningRule(entry){
 fail(object(entry));
 if(entry.rawRenderedRule===undefined)return derive(entry);
 fail(object(entry.rawRenderedRule)&&entry.rawRenderedRule.rawRenderedRule===undefined);
 const raw=entry.rawRenderedRule;
 for(const key of ['sourceTenant','sourceTypeId','url','capturedAt','title'])if(raw[key]!==undefined&&entry[key]!==undefined)fail(raw[key]===entry[key],'OPENING_RULE_RAW_CORE_MISMATCH');
 if(entry.periodUnit!==undefined)fail(same(entry.periodUnit,raw.periodUnit),'OPENING_RULE_RAW_CORE_MISMATCH');
 const core=derive(raw);let supplied;
 try{supplied=derive(entry);}catch(error){if(error?.code?.startsWith('OPENING_RULE_'))fail(false,'OPENING_RULE_RAW_CORE_MISMATCH');throw error;}
 fail(same(core,supplied),'OPENING_RULE_RAW_CORE_MISMATCH');
 return core;
}

/** Inclusive source UTC+03 civil days: activation day is day one. */
export function sourceFirstUseDayExpiry(activatedAt,days){
 fail(typeof activatedAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(activatedAt)&&Number.isSafeInteger(days)&&days>0,'OPENING_RULE_ACTIVATION_DATE_INVALID');
 const instant=Date.parse(activatedAt);fail(Number.isFinite(instant),'OPENING_RULE_ACTIVATION_DATE_INVALID');
 const day=activatedAt.slice(0,10),calendar=new Date(`${day}T00:00:00.000Z`);
 fail(Number.isFinite(calendar.getTime())&&calendar.toISOString().slice(0,10)===day,'OPENING_RULE_ACTIVATION_DATE_INVALID');
 const localDay=new Date(instant+3*3600000);localDay.setUTCHours(0,0,0,0);
 const expiry=localDay.getTime()+days*86400000-3*3600000-1;
 fail(Number.isSafeInteger(expiry)&&Number.isFinite(new Date(expiry).getTime()),'OPENING_RULE_ACTIVATION_DATE_INVALID');
 return new Date(expiry).toISOString();
}

/** Source months sum UTC+03 civil calendar month lengths, starting activation month. */
export function sourceFirstUseMonthExpiry(activatedAt,months){
 fail(Number.isSafeInteger(months)&&months>=1&&months<=99,'OPENING_RULE_ACTIVATION_DATE_INVALID');
 sourceFirstUseDayExpiry(activatedAt,1);
 const local=new Date(Date.parse(activatedAt)+3*3600000);let days=0;
 for(let offset=0;offset<months;offset++){
  const end=new Date(0);end.setUTCFullYear(local.getUTCFullYear(),local.getUTCMonth()+offset+1,0);end.setUTCHours(0,0,0,0);days+=end.getUTCDate();
 }
 return sourceFirstUseDayExpiry(activatedAt,days);
}
