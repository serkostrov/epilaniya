/** Independent readback of persisted TEST facts and calculated results. */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {ROOT,settings} from '../../modules/domain/config.mjs';
const read=name=>JSON.parse(fs.readFileSync(`${ROOT}/.runtime/${name}`,'utf8'));
const plan=read('showcase-demo.json'),f=read('test-fixture.json'),token=read('frontend-operator-token.json').access_token;
assert.equal(plan.testOnly,true);assert.equal(plan.networkId,f.networkId);assert.equal(plan.reportsReady,true);
async function api(route,options={}){const response=await fetch(`http://127.0.0.1:${settings().port}`+route,{...options,headers:{authorization:'Bearer '+token,'content-type':'application/json'},signal:AbortSignal.timeout(120000)});const result=await response.json();assert.ok(response.ok,JSON.stringify(result));return result;}
const recordPath=(h,id='')=>`/v1/records/${h}${id?'/'+id:''}?networkId=${f.networkId}`;
async function list(h){const out=[];for(let offset=0;;offset+=100){const p=await api(recordPath(h)+`&limit=100&offset=${offset}`);out.push(...p.records);if(out.length>=p.total)return out;}}
const handles=['sales','refunds','refund_items','money_movements','receivables','client_products','client_product_units','visits','visit_items','service_deliveries','clients','integration_connections','attribution_entries','expenses','payroll_lines','sales_tasks','scheduled_actions'];
const data=Object.fromEntries(await Promise.all(handles.map(async h=>[h,await list(h)])));
const sum=(rows,key)=>rows.reduce((n,r)=>n+BigInt(r[key]??0),0n);
const newClients=new Set(plan.scenarios.map(s=>s.clientId)),allClients=new Set([...newClients,...plan.linkedCrm.map(s=>s.clientId)]);
function finance(ids){
 const sales=data.sales.filter(s=>ids.has(s.client_id)),money=data.money_movements.filter(m=>ids.has(m.client_id)&&m.state==='posted'),receivables=data.receivables.filter(r=>ids.has(r.client_id));
 const saleIds=new Set(sales.map(s=>s.recordID)),refunds=data.refunds.filter(r=>saleIds.has(r.sale_id)&&r.state==='posted'),refundIds=new Set(refunds.map(r=>r.recordID));
 const refundItems=data.refund_items.filter(r=>refundIds.has(r.refund_id));
 const gross=sum(sales,'total_minor'),refund=sum(refundItems,'refund_minor')+sum(refundItems,'cancel_obligation_minor'),paid=sum(money.filter(m=>m.kind==='receipt'),'amount_minor')-sum(money.filter(m=>m.kind==='refund'),'amount_minor'),debt=sum(receivables,'outstanding_minor');
 assert.equal(gross-refund,paid+debt,'Net sales must equal net receipts plus outstanding receivables');
 return {clients:ids.size,sales:sales.length,gross:gross.toString(),refund:refund.toString(),net:(gross-refund).toString(),paid:paid.toString(),debt:debt.toString()};
}
const fresh=finance(newClients),all=finance(allClients);
assert.deepEqual(fresh,{clients:14,sales:11,gross:'6140000',refund:'540000',net:'5600000',paid:'4450000',debt:'1150000'});
assert.equal(all.sales,14);assert.equal(all.net,'7510000');assert.equal(all.paid,'5760000');assert.equal(all.debt,'1750000');
const unit=data.client_product_units.find(u=>u.client_product_id===plan.commands['sale-6'].result.products[0].recordID);
assert.equal(Number(unit.remaining_quantity),2,'One package procedure must be consumed');
const linked=plan.linkedCrm[0],visitItem=data.visit_items.find(i=>i.visit_id===linked.visitId),sale=data.sales.find(s=>s.recordID===linked.saleId);
assert.equal(sale.visit_id,linked.visitId);assert.equal(sale.lead_id,linked.leadId);assert.ok(visitItem.sale_item_id);
assert.ok(data.service_deliveries.some(d=>d.visit_item_id===visitItem.recordID&&d.sale_item_id===visitItem.sale_item_id),'Completed visit must have an actual linked delivery');
assert.ok(data.integration_connections.every(c=>!c.enabled),'No external provider may be enabled');
const report={checkedAt:new Date().toISOString(),period:{from:plan.periodFrom,to:plan.periodTo},fresh,all,packageRemaining:unit.remaining_quantity,linkedVisit:linked.visitId,channels:{},bases:{},providersEnabled:0};
const schema=await api(`/v1/schema?networkId=${f.networkId}`);report.backgroundActionPermissions=[];
for(const code of ['WF-13','WF-14','WF-15']){
 assert.ok(!schema.permissions.actions.includes(code));
 const response=await fetch(`http://127.0.0.1:${settings().port}/v1/actions/${code}`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({operationKey:`showcase-denied:${code}`,request:{networkId:f.networkId}})});
 const error=await response.json();assert.equal(response.status,403);assert.equal(error.error.code,'ROLE_FORBIDDEN');report.backgroundActionPermissions.push({code,status:response.status});
}
for(const basis of ['sales','cash','debt','revenue']){
 const run=await api(recordPath('calculation_runs',plan.reports[basis].attributionId));assert.equal(run.state,'succeeded');assert.ok(run.activated_at);
 const entries=data.attribution_entries.filter(e=>e.calculation_run_id===run.recordID&&newClients.has(e.client_id));
 const totals=f.attributionPolicyIds.map(p=>sum(entries.filter(e=>e.policy_id===p),'amount_minor').toString());
 assert.equal(new Set(totals).size,1,`${basis}: model totals must agree`);
 if(basis==='sales')assert.equal(totals[0],fresh.net);if(basis==='cash')assert.equal(totals[0],fresh.paid);if(basis==='debt')assert.equal(totals[0],fresh.debt);
 report.bases[basis]={runId:run.recordID,ownTotal:totals[0],policyTotals:totals};
 if(basis==='sales'){
  const s2=plan.scenarios[2];assert.equal(sum(entries.filter(e=>e.policy_id===f.attributionPolicyIds[0]&&e.client_id===s2.clientId&&e.channel_id===plan.setup.channels[2]),'amount_minor'),700000n);
  assert.equal(sum(entries.filter(e=>e.policy_id===f.attributionPolicyIds[1]&&e.client_id===s2.clientId&&e.channel_id===plan.setup.channels[1]),'amount_minor'),700000n);
  const analytic=await api(recordPath('calculation_runs',plan.reports.sales.analyticsId));const reports=analytic.result_summary_json.reports;
  assert.equal(reports.length,8);
  for(const metric of reports)for(const row of metric.rows.filter(r=>plan.setup.channels.includes(r.channel_id))){
   report.channels[row.channel_id]??={};report.channels[row.channel_id][metric.code]={value:row.value,reason:row.reason,variables:row.variables};
   if(metric.code.endsWith('_ROAS')){if(row.channel_id===plan.setup.channels[3])assert.equal(row.reason,'MISSING_COST_DATA');else{assert.equal(row.reason,null);assert.ok(BigInt(row.value)>0n);}}
  }
 }
}
const accountBalances={};for(const id of [plan.setup.accountId,plan.setup.bankId]){
 const account=await api(recordPath('cash_accounts',id));let balance=BigInt(account.opening_balance_minor);
 for(const m of data.money_movements.filter(m=>m.state==='posted')){
  if(m.cash_account_id===id)balance+=(m.kind==='receipt'?1n:-1n)*BigInt(m.amount_minor);
  if(m.kind==='transfer'&&m.destination_account_id===id)balance+=BigInt(m.amount_minor);
 }
 accountBalances[id]=balance.toString();
}
assert.equal(accountBalances[plan.setup.accountId],'13260000');assert.equal(accountBalances[plan.setup.bankId],'20200000');report.accountBalances=accountBalances;
if(plan.operations){
 const payroll=plan.operations.payroll;
 report.operations={payroll,taskIds:plan.operations.taskIds,...plan.operations.total};
 assert.equal(plan.operations.taskIds.length,5);
 assert.ok(data.sales_tasks.some(t=>newClients.has(t.client_id)));
 const followUp=data.scheduled_actions.find(a=>a.dedupe_key==='DEMO_SHOWCASE_V1_FOLLOW_UP');
 assert.ok(followUp,'Scheduled TEST follow-up must remain traceable');
 assert.ok(['pending','done'].includes(followUp.state),'TEST follow-up must not fail or disappear');
 if(followUp.state==='done'){
  assert.ok(Number(followUp.attempts)>0);
  assert.equal(followUp.last_error_code??null,null);
  assert.ok(followUp.result_json,'Completed TEST follow-up must retain its result');
 }
 report.operations.followUpState=followUp.state;
 assert.equal(sum(data.payroll_lines.filter(l=>l.payroll_run_id===payroll.runId),'amount_minor').toString(),'9445000');
 assert.equal(payroll.totalMinor,'9445000');
}
if(process.argv.includes('--replay')){const entry=plan.commands['sale-0'];const before=data.sales.length;const replay=await api('/v1/actions/'+entry.code,{method:'POST',body:JSON.stringify({operationKey:entry.operationKey,request:entry.request})});assert.equal(replay.result.sale.recordID,entry.result.sale.recordID);assert.equal((await list('sales')).length,before);report.idempotencyReplay=true;}
const directory=`${ROOT}/docs/frontend-evidence/showcase`;fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(directory+'/data-verification.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({ok:true,...report,channels:Object.keys(report.channels)},null,2));
