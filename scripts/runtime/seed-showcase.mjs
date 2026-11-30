/** Local, repeatable TEST scenarios. Facts go through public native workflows. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {ROOT, settings} from '../../modules/domain/config.mjs';

const state=path.join(ROOT,'.runtime'),read=name=>JSON.parse(fs.readFileSync(path.join(state,name),'utf8'));
const fixture=read('test-fixture.json'), operator=read('frontend-operator.json'), crm=read('crm-demo.json');
const file=path.join(state,'showcase-demo.json'), prefix='DEMO_SHOWCASE_V1';
const tokens={admin:read('admin-token.json').access_token,operator:read('frontend-operator-token.json').access_token};
const base=`http://127.0.0.1:${settings().port}`;
assert.equal(operator.testOnly,true);assert.equal(operator.networkId,fixture.networkId);assert.equal(crm.networkId,fixture.networkId);
let plan=fs.existsSync(file)?read('showcase-demo.json'):null;
if(!plan){
 const now=new Date(),day=now.toISOString().slice(0,10),next=new Date(now);next.setUTCDate(next.getUTCDate()+1);
 const last=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,0)).toISOString().slice(0,10);
 plan={version:1,testOnly:true,networkId:fixture.networkId,branchId:fixture.branchA,day,calendarDay:next.toISOString().slice(0,10),periodFrom:day.slice(0,8)+'01',periodTo:last,commands:{},setup:{},scenarios:[]};
}
assert.equal(plan.testOnly,true);assert.equal(plan.networkId,fixture.networkId);assert.equal(plan.branchId,fixture.branchA);
function save(){fs.writeFileSync(file+'.tmp',JSON.stringify(plan,null,2)+'\n',{mode:0o600});fs.renameSync(file+'.tmp',file);}
async function api(route,{role='admin',method='GET',body}={}){
 const response=await fetch(base+route,{method,headers:{authorization:'Bearer '+tokens[role],'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(125000)});
 const value=await response.json();if(!response.ok||value.error)throw new Error(`${route.split('?')[0]}: ${response.status} ${JSON.stringify(value.error??value)}`);return value;
}
const recordPath=(handle,id='')=>`/v1/records/${handle}${id?'/'+id:''}?networkId=${fixture.networkId}`;
async function list(handle,filters={}){const records=[];for(let offset=0;;offset+=100){const q=new URLSearchParams({limit:'100',offset:String(offset),...Object.fromEntries(Object.entries(filters).map(([k,v])=>['filter.'+k,String(v)]))});const p=await api(recordPath(handle)+'&'+q);records.push(...p.records);if(records.length>=p.total)return records;}}
async function ensure(handle,match,values){const rows=await list(handle,match);assert.ok(rows.length<=1,handle+' duplicate configuration');return rows[0]??api(recordPath(handle),{method:'POST',body:{values:{...match,...values}}});}
async function action(key,code,request,role='operator'){
 if(plan.commands[key]?.result)return plan.commands[key].result;
 const entry=plan.commands[key]??={code,role,operationKey:`showcase:v1:${fixture.networkId}:${key}`,request:{networkId:fixture.networkId,...request}};
 assert.equal(entry.code,code);save();
 const result=await api('/v1/actions/'+code,{role:entry.role,method:'POST',body:{operationKey:entry.operationKey,request:entry.request}});
 assert.equal(result.ok,true);entry.result=result.result;entry.operationId=result.operationId;save();return entry.result;
}
const network=await api(recordPath('networks',fixture.networkId));assert.match(network.code,/^TEST_/);assert.equal(network.active,true);
assert.ok((await list('integration_connections')).every(c=>!c.enabled),'Providers must remain disabled');
const own=code=>`${prefix}_${code}`;
const channels=[];
for(const [code,name,group,direct] of [['SEARCH','Яндекс · поиск','Платная реклама',false],['VK','VK · объявления','Платная реклама',false],['MAPS','Карты · профиль студии','Локальный поиск',false],['FRIENDS','Рекомендации клиентов','Сарафанное радио',true]])channels.push(await ensure('channels',{code:own(code)},{name:'Демо — '+name,group_name:group,is_direct:direct,is_unknown:false,active:true}));
const services=[];
for(const [code,name,price,duration]of [['SMALL','Подмышки','150000','15'],['MEDIUM','Голени','350000','30'],['FULL','Ноги полностью','550000','45']])services.push(await ensure('services',{code:own(code)},{name:'Демо — '+name,category:'Лазерная эпиляция',base_price_minor:price,duration_minutes:duration,resource_type_ids:[],requires_resource:false,is_promotion:false,for_new_clients:false,active:true}));
for(const s of services)await ensure('service_offers',{service_id:s.recordID,branch_id:fixture.branchA},{price_minor:s.base_price_minor,duration_minutes:s.duration_minutes,online_available:true,active:true});
const retail=await ensure('retail_items',{code:own('CARE')},{name:'Демо — уход после процедуры',price_minor:'190000',branch_ids:[fixture.branchA],active:true});
const product=await ensure('product_templates',{code:own('PACKAGE')},{name:'Демо — курс «Голени», 3 процедуры',kind:'package',price_minor:'900000',validity_days:'180',branch_ids:[fixture.branchA],installments_allowed:true,active:true});
await ensure('product_template_items',{template_id:product.recordID,service_id:services[1].recordID},{quantity:'3',allocation_weight:'10000',sort_order:'1'});
const certificate=await ensure('product_templates',{code:own('GIFT')},{name:'Демо — сертификат 10 000 ₽',kind:'certificate',price_minor:'1000000',face_value_minor:'1000000',validity_days:'365',branch_ids:[fixture.branchA],installments_allowed:false,active:true});
const position=await ensure('positions',{code:own('MASTER')},{name:'Демо — мастер студии',active:true});
const employees=[];
for(const [i,name]of ['Марина Орлова','Софья Лебедева'].entries()){
 const {employee}=await action('employee-'+i,'WF-29',{employee:{full_name:'Демо — '+name,position_id:position.recordID,status:'active',sales_specialization:'master'},branches:[{branchId:fixture.branchA,validFrom:plan.periodFrom,canReceiveVisits:true}]},'admin');employees.push(employee);
 for(const s of services)await ensure('employee_services',{employee_id:employee.recordID,service_id:s.recordID},{active:true});
 await action('work-'+i,'WF-04',{mode:'work_interval',branchId:fixture.branchA,employeeId:employee.recordID,startsAt:plan.calendarDay+'T06:00:00Z',endsAt:plan.calendarDay+'T18:00:00Z',kind:'work',note:'Демо — смена для просмотра журнала'});
}
const account=await ensure('cash_accounts',{code:own('CASH')},{name:'Демо — касса студии',branch_id:fixture.branchA,kind:'cash',currency:'RUB',opening_balance_minor:'10000000',opening_balance_at:plan.periodFrom+'T00:00:00Z',active:true});
const bank=await ensure('cash_accounts',{code:own('BANK')},{name:'Демо — расчётный счёт',branch_id:fixture.branchA,kind:'bank',currency:'RUB',opening_balance_minor:'20000000',opening_balance_at:plan.periodFrom+'T00:00:00Z',active:true});
for(const [i,c]of channels.entries()){
 await action('alias-'+i,'WF-16',{sourceSystem:'showcase_form',rawKey:['yandex_search','vk_ads','maps_profile','friend'][i],channelId:c.recordID,reason:'Демо — сопоставление внешнего источника'});
 await ensure('booking_links',{slug:'demo-showcase-'+i},{name:'Демо — запись · '+c.name.replace('Демо — ',''),channel_id:c.recordID,branch_id:fixture.branchA,service_id:services[i%3].recordID,booking_policy_id:fixture.bookingPolicyId,form_config_json:{fields:['name','phone','service','datetime'],demo:true},utm_defaults_json:{utm_source:['yandex','vk','maps','referral'][i],utm_medium:i<2?'cpc':'referral',utm_campaign:'demo_studio_september'},active:true});
}
plan.setup={...plan.setup,channels:channels.map(r=>r.recordID),services:services.map(r=>r.recordID),employees:employees.map(r=>r.recordID),accountId:account.recordID,bankId:bank.recordID,packageId:product.recordID,certificateId:certificate.recordID};save();
console.log(JSON.stringify({phase:'configuration',channels:channels.length,services:services.length,employees:employees.length}));

const names=['Анастасия Волкова','Екатерина Морозова','Полина Соколова','Виктория Смирнова','Алина Кузнецова','Ксения Попова','Вероника Павлова','Татьяна Васильева','Наталья Новикова','Юлия Макарова','Светлана Захарова','Олеся Фёдорова','Людмила Белова','Диана Алексеева'];
const notes=['Полная оплата услуги','Курс в рассрочку, первый взнос','Первое касание — Карты, продажа — VK','Консультация, решение отложено','Неоплаченная услуга, просроченный долг','Возврат товара после полной оплаты','Оплаченный курс, одна процедура оказана','Подарочный сертификат','Повторная продажа постоянному клиенту','Частичный возврат: одна из двух услуг','Запись через профиль студии на Картах','Подтверждённая запись без продажи','Отказ после консультации','Новая заявка с сайта'];
for(const [i,fullName]of names.entries()){
 const first=channels[i%4],last=channels[i===2?1:i%4],hour=8+i%4;
 const {client}=await action('client-'+i,'WF-01',{fullName:'Демо — '+fullName,contacts:[{kind:'phone',value:`+79995550${String(i+1).padStart(3,'0')}`,primary:true},{kind:'email',value:`showcase-${i+1}@example.test`}],note:'ДЕМО: '+notes[i]+'. Вымышленные данные.',responsibleEmployeeId:employees[i%2].recordID,sourceId:first.recordID,sourceSystem:'showcase_form',occurredAt:plan.day+'T07:00:00Z'});
 const {lead}=await action('lead-'+i,'WF-02',{clientId:client.recordID,branchId:fixture.branchA,responsibleEmployeeId:employees[i%2].recordID,sourceId:last.recordID,serviceId:services[i%3].recordID,origin:'integration',sourceSystem:'showcase_form',externalEventId:own('LEAD_'+i),occurredAt:plan.day+'T08:00:00Z',utmSource:['yandex','vk','maps','referral'][i===2?1:i%4],utmMedium:i%4<2?'cpc':'referral',utmCampaign:'Демо — сентябрьская запись',utmContent:'creative_'+(i%3+1),utmTerm:i%4===0?'лазерная эпиляция':undefined,rawSource:last.name,note:'ДЕМО: '+notes[i],nextContactAt:plan.calendarDay+`T${String(hour).padStart(2,'0')}:00:00Z`});
 const scenario=plan.scenarios[i]??={index:i,name:fullName,description:notes[i],clientId:client.recordID,leadId:lead.recordID,sourceId:last.recordID,sales:[],visits:[]};save();
 if([3,11,13].includes(i))await action('stage-'+i,'WF-03',{leadId:lead.recordID,stateId:i===3?crm.setup.consultationId:crm.setup.contactId,actionCode:'crm_move',expectedRevision:lead.revision});
 if(i===12)await action('stage-'+i,'WF-03',{leadId:lead.recordID,stateId:crm.setup.refusedId,declineReasonId:crm.setup.declineReasonId,actionCode:'crm_move',expectedRevision:lead.revision});
 if([3,11,12,13].includes(i))continue;
 let items=[{kind:'service',serviceId:services[1].recordID}];
 if([1,6].includes(i))items=[{kind:'package',productTemplateId:product.recordID}];
 if(i===2)items=[{kind:'service',serviceId:services[0].recordID},{kind:'service',serviceId:services[2].recordID}];
 if(i===4)items=[{kind:'service',serviceId:services[2].recordID}];
 if(i===5)items=[{kind:'retail',retailItemId:retail.recordID}];
 if(i===7)items=[{kind:'certificate',productTemplateId:certificate.recordID}];
 if(i===8)items=[{kind:'service',serviceId:services[0].recordID}];
 if(i===9)items=[{kind:'service',serviceId:services[1].recordID,quantity:'2'}];
 const installments=i===1?[{dueAt:plan.day+'T09:00:00Z',amountMinor:'300000'},{dueAt:plan.periodTo+'T09:00:00Z',amountMinor:'300000'},{dueAt:new Date(Date.parse(plan.periodTo+'T09:00:00Z')+7*86400000).toISOString(),amountMinor:'300000'}]:undefined;
 const sale=await action('sale-'+i,'WF-08',{clientId:client.recordID,branchId:fixture.branchA,sellerId:employees[i%2].recordID,sourceId:last.recordID,leadId:lead.recordID,items,salesPolicyId:fixture.salesPolicyId,accountingPolicyId:fixture.accountingPolicyId,soldAt:plan.day+'T09:00:00Z',number:`ДЕМО-${String(i+1).padStart(3,'0')}`,note:notes[i],installments});
 scenario.saleId=sale.sale.recordID;scenario.sales=[sale.sale.recordID];save();
 if(i!==4)await action('payment-'+i,'WF-09',{clientId:client.recordID,saleId:sale.sale.recordID,cashAccountId:i%2?bank.recordID:account.recordID,categoryId:fixture.incomeCategoryId,amountMinor:i===1?'300000':sale.sale.total_minor,policyId:fixture.salesPolicyId,occurredAt:plan.day+'T10:00:00Z'});
 if([5,9].includes(i))await action('refund-'+i,'WF-11',{saleId:sale.sale.recordID,branchId:fixture.branchA,cashAccountId:i%2?bank.recordID:account.recordID,categoryId:fixture.incomeCategoryId,items:[{saleItemId:sale.items[0].recordID,quantity:'1'}],reason:'Демо — '+notes[i]});
 if(i===8){const repeat=await action('sale-repeat','WF-08',{clientId:client.recordID,branchId:fixture.branchA,sellerId:employees[0].recordID,sourceId:channels[3].recordID,items:[{kind:'service',serviceId:services[1].recordID}],salesPolicyId:fixture.salesPolicyId,accountingPolicyId:fixture.accountingPolicyId,soldAt:plan.day+'T11:00:00Z',number:'ДЕМО-009-ПОВТОР',note:'Демо — вторая покупка'});await action('payment-repeat','WF-09',{clientId:client.recordID,saleId:repeat.sale.recordID,cashAccountId:bank.recordID,categoryId:fixture.incomeCategoryId,amountMinor:repeat.sale.total_minor,policyId:fixture.salesPolicyId,occurredAt:plan.day+'T12:00:00Z'});scenario.sales.push(repeat.sale.recordID);save();}
 if(![1,4].includes(i))await action('stage-'+i,'WF-03',{leadId:lead.recordID,stateId:fixture.states.lead_closed,actionCode:'close',expectedRevision:lead.revision});
 else await action('stage-'+i,'WF-03',{leadId:lead.recordID,stateId:crm.setup.consultationId,actionCode:'crm_move',expectedRevision:lead.revision});
}
console.log(JSON.stringify({phase:'sales',clients:plan.scenarios.length,sales:plan.scenarios.reduce((n,s)=>n+s.sales.length,0)}));

// Correct only editable demo annotations from the first seed revision. Keep
// posted documents, original command requests and their audit trail immutable.
for(const i of [2,10])if(plan.scenarios[i].description!==notes[i]){
 const scenario=plan.scenarios[i];
 const client=await api(recordPath('clients',scenario.clientId));
 await action('correct-source-note-'+i,'WF-01',{clientId:client.recordID,expectedRevision:client.revision,note:'ДЕМО: '+notes[i]+'. Вымышленные данные. Источник уточнён по сохранённым касаниям.'});
 const lead=await api(recordPath('leads',scenario.leadId));
 if(lead.note!=='ДЕМО: '+notes[i])await api(recordPath('leads',lead.recordID),{role:'operator',method:'PATCH',body:{values:{note:'ДЕМО: '+notes[i]},expectedRevision:lead.revision}});
 scenario.description=notes[i];save();
}

for(const i of [0,1,2,3,4,6,8,10,11,13]){
 const scenario=plan.scenarios[i],sale=plan.commands['sale-'+i]?.result,employee=employees[i%2];
 let service=services[i%3],unitId;
 if(i===6){service=services[1];unitId=(await list('client_product_units',{client_product_id:sale.products[0].recordID}))[0].recordID;}
 const visit=await action('visit-'+i,'WF-04',{clientId:scenario.clientId,branchId:fixture.branchA,employeeId:employee.recordID,startsAt:plan.calendarDay+`T${String(6+Math.floor(i/2)).padStart(2,'0')}:00:00Z`,items:[{serviceId:service.recordID,quantity:'1',...(unitId?{clientProductUnitId:unitId}:{})}],policyId:fixture.bookingPolicyId,sourceId:scenario.sourceId,leadId:scenario.leadId,origin:'admin',purpose:unitId?'existing_product':'new_sale',note:'ДЕМО: '+scenario.description});
 scenario.visits=[visit.visit.recordID];save();
 if([0,6,8].includes(i))await action('visit-state-'+i,'WF-06',{visitId:visit.visit.recordID,stateId:fixture.states.completed,actionCode:'complete',expectedRevision:visit.visit.revision,reason:'Демо — моделирование оказанной услуги'});
 else if(i===3)await action('visit-state-'+i,'WF-05',{visitId:visit.visit.recordID,mode:'cancel',stateId:fixture.states.cancelled,actionCode:'cancel',expectedRevision:visit.visit.revision,reason:'Демо — клиент перенёс планы'});
 else if(i===4)await action('visit-state-'+i,'WF-06',{visitId:visit.visit.recordID,stateId:fixture.states.no_show,actionCode:'no_show',expectedRevision:visit.visit.revision,reason:'Демо — неявка'});
 else if([1,2,11].includes(i))await action('visit-state-'+i,'WF-06',{visitId:visit.visit.recordID,stateId:fixture.states.confirmed,actionCode:'confirm',expectedRevision:visit.visit.revision});
}
for(const [i,amount]of ['1200000','800000','300000'].entries())await action('expense-'+i,'WF-30',{mode:'expense',cashAccountId:bank.recordID,categoryId:fixture.expenseCategoryId,channelId:channels[i].recordID,amountMinor:amount,occurredAt:plan.day+'T06:00:00Z',incurredAt:plan.day+'T06:00:00Z',periodFrom:plan.periodFrom,periodTo:plan.periodTo,note:'Демо — рекламные расходы за период'});
await action('transfer','WF-30',{mode:'transfer',cashAccountId:account.recordID,destinationAccountId:bank.recordID,categoryId:fixture.transferCategoryId,amountMinor:'500000',occurredAt:plan.day+'T12:00:00Z',note:'Демо — внесение наличной выручки на счёт'});
plan.factsReady=true;save();
console.log(JSON.stringify({phase:'facts-ready',day:plan.calendarDay,visits:plan.scenarios.reduce((n,s)=>n+s.visits.length,0),manifest:'.runtime/showcase-demo.json'}));

export {plan,save,action,api,list,ensure,fixture,operator,channels,employees,recordPath,own};
