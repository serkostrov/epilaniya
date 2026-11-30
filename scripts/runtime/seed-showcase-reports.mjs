/** Persist calculations from local TEST workflow facts, never precomputed UI rows. */
import assert from 'node:assert/strict';
import {plan,save,action,ensure,fixture,own} from './seed-showcase.mjs';

assert.equal(plan.factsReady,true);
assert.equal(plan.linkedCrm?.length,3,'Run seed-linked-crm-showcase.mjs before reports');
const range={periodFrom:plan.periodFrom,periodTo:plan.periodTo,branchIds:[fixture.branchA]};
const variable=name=>({var:name}), divide=(a,b)=>({op:'div',args:[a,b]});
const specs=[
 ['SALES','Продажи за вычетом возвратов','sales',variable('amount_minor'),['amount_minor'],'optional','money'],
 ['COST','Расходы на рекламу','sales',variable('expenses_minor'),['expenses_minor'],'required','money'],
 ['LEADS','Количество заявок','sales',variable('leads'),['leads'],'optional','count'],
 ['AVERAGE','Средняя продажа с учётом возвратов','sales',divide(variable('amount_minor'),variable('sales_count')),['amount_minor','sales_count'],'optional','money'],
 ['CPL','Стоимость заявки','sales',divide(variable('expenses_minor'),variable('leads')),['expenses_minor','leads'],'required','money'],
 ['ROAS','Продажи к рекламным расходам, %','sales',divide({op:'mul',args:[variable('amount_minor'),'100']},variable('expenses_minor')),['amount_minor','expenses_minor'],'required','percent'],
 ['ATTENDED','Состоявшиеся визиты','sales',variable('attended'),['attended'],'optional','count'],
 ['REPEAT','Повторные продажи','sales',variable('repeat_sales_count'),['repeat_sales_count'],'optional','count'],
 ['CASH','Полученные оплаты за вычетом возвратов','cash',variable('amount_minor'),['amount_minor'],'optional','money'],
 ['REVENUE','Признанная выручка','revenue',variable('amount_minor'),['amount_minor'],'optional','money'],
 ['DEBT','Остаток долга на конец периода','debt',variable('amount_minor'),['amount_minor'],'optional','money'],
];
const metrics=[];
for(const [code,name,basis,formula,fields,cost,kind] of specs)metrics.push(await ensure('analytics_metrics',{code:own('METRIC_'+code)},{name:'Демо — '+name,basis,period_basis:{sales:'sale_date',cash:'cash_date',revenue:'accrual_date',debt:'sale_date'}[basis],formula_json:formula,dimensions_json:['channel'],zero_denominator_json:{value:null},required_data_json:{fields,cost},format_json:{kind},active:true}));
plan.setup.metricIds=metrics.map(m=>m.recordID);save();
const accounting=await action('report-accounting','WF-31',{...range,policyId:fixture.accountingPolicyId,mode:'activate'},'admin');
plan.reports??={};plan.reports.accountingId=accounting.run.recordID;save();
console.log(JSON.stringify({phase:'accounting',runId:accounting.run.recordID,entries:accounting.entries.length}));
// Sales is last so the default most recent report presents the full channel dashboard.
for(const basis of ['cash','revenue','debt','sales']){
 const attribution=await action('report-attribution-'+basis,'WF-32',{...range,policyIds:fixture.attributionPolicyIds,basis,mode:'activate',...(basis==='revenue'?{accountingRunId:accounting.run.recordID}:{})},'admin');
 const analytics=await action('report-analytics-'+basis,'WF-33',{...range,metricIds:metrics.filter(m=>m.basis===basis).map(m=>m.recordID),attributionRunId:attribution.run.recordID,policyId:fixture.attributionPolicyIds[1]},'admin');
 plan.reports[basis]={attributionId:attribution.run.recordID,analyticsId:analytics.run.recordID};save();
 console.log(JSON.stringify({phase:basis,attributionEntries:attribution.entries.length,totals:attribution.totals,metrics:analytics.reports.length,rows:analytics.reports.reduce((n,r)=>n+r.rows.length,0)}));
}
plan.reportsReady=true;save();
