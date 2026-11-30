import test from 'node:test';
import assert from 'node:assert/strict';
import {guardPostingDate,postSale,postPayment,applyExistingCredit,refundSale,expenseOrTransfer} from '../../modules/domain/finance/finance.mjs';
import {settleCertificate,restoreCertificateAllocation} from '../../modules/domain/finance/certificate-settlement.mjs';

const txFor=timezone=>({networkId:'1',async get(handle,id){assert.equal(handle,'branches');assert.equal(id,'2');return{recordID:'2',network_id:'1',timezone};},async list(){return[{state:'closed',period_from:'2026-10-01',period_to:'2026-10-31'}];}});

test('closed period follows the posting branch civil date across UTC month boundaries',async()=>{
 await assert.rejects(guardPostingDate(txFor('Europe/Moscow'),'2026-10-01T01:00:00+03:00','2'),e=>e.code==='PERIOD_CLOSED');
 await assert.rejects(guardPostingDate(txFor('America/Los_Angeles'),'2026-10-31T18:00:00-07:00','2'),e=>e.code==='PERIOD_CLOSED');
 await guardPostingDate(txFor('Europe/Moscow'),'2026-10-31T22:00:00Z','2');
});

test('financial writer paths reject a closed branch day before writing',async()=>{
 const actor={id:'1',networkId:'1',superuser:true,branches:['2']};
 const nowDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
 const records={branches:{recordID:'2',network_id:'1',timezone:'Europe/Moscow'},networks:{recordID:'1',base_currency:'RUB'},clients:{recordID:'5',network_id:'1',active:true},cash_accounts:{recordID:'20',network_id:'1',branch_id:'2',active:true,currency:'RUB'},sales:{recordID:'80',network_id:'1',branch_id:'2',client_id:'5'},certificate_allocations:{recordID:'10',network_id:'1',unit_id:'11',receivable_id:'13'},client_product_units:{recordID:'11',network_id:'1',client_product_id:'12'},client_products:{recordID:'12',network_id:'1',client_id:'5'},receivables:{recordID:'13',network_id:'1',origin_branch_id:'2',client_id:'5'}};
 const cases=[
  ['sale',tx=>postSale(tx,actor,{branchId:'2',clientId:'5',soldAt:'2026-10-01T01:00:00+03:00'})],
  ['payment',tx=>postPayment(tx,actor,{clientId:'5',cashAccountId:'20',occurredAt:'2026-10-01T01:00:00+03:00'})],
  ['expense',tx=>expenseOrTransfer(tx,actor,{mode:'expense',cashAccountId:'20',occurredAt:'2026-10-01T01:00:00+03:00'})],
  ['transfer',tx=>expenseOrTransfer(tx,actor,{mode:'transfer',cashAccountId:'20',occurredAt:'2026-10-01T01:00:00+03:00'})],
  ['expense incurred date',tx=>expenseOrTransfer(tx,actor,{mode:'expense',cashAccountId:'20',occurredAt:'2026-09-01T00:00:00Z',incurredAt:'2026-10-01T01:00:00+03:00'})],
  ['existing credit',tx=>applyExistingCredit(tx,actor,{branchId:'2',saleId:'80',expectedSaleRevision:1})],
  ['refund',tx=>refundSale(tx,actor,{saleId:'80'})],
  ['certificate spend',tx=>settleCertificate(tx,actor,{branchId:'2',clientId:'5',occurredAt:'2026-10-01T01:00:00+03:00'},{guardPostingDate})],
  ['certificate restore',tx=>restoreCertificateAllocation(tx,actor,{allocationId:'10',amountMinor:'1',occurredAt:'2026-10-01T01:00:00+03:00'},{guardPostingDate})],
 ];
 for(const [name,run] of cases){
  const tx={networkId:'1',certificateIntent:{kind:'spend',clientId:'5',branchId:'2'},writes:[],async lock(){},async get(handle){if(!records[handle])throw new Error(`unexpected ${handle}`);return records[handle];},async list(handle){assert.equal(handle,'payroll_periods');return[{state:'closed',period_from:'2026-10-01',period_to:'2026-10-31'},{state:'closed',period_from:nowDay,period_to:nowDay}];},async create(handle){this.writes.push(handle);}};
  await assert.rejects(run(tx),e=>e.code==='PERIOD_CLOSED',name);assert.deepEqual(tx.writes,[],name);
 }
});

test('rejects future dates and missing or invalid branch context',async()=>{
 await assert.rejects(guardPostingDate(txFor('UTC'),new Date(Date.now()+30000).toISOString(),'2'),e=>e.code==='FUTURE_POSTING_FORBIDDEN');
 await assert.rejects(guardPostingDate(txFor('UTC'),'2026-09-01T00:00:00Z'),e=>e.code==='BRANCH_REQUIRED');
 await assert.rejects(guardPostingDate(txFor(null),'2026-09-01T00:00:00Z','2'),e=>e.code==='BRANCH_TIMEZONE_REQUIRED');
 await assert.rejects(guardPostingDate(txFor('Invalid/Zone'),'2026-09-01T00:00:00Z','2'),e=>e.code==='BRANCH_TIMEZONE_INVALID');
 await assert.rejects(guardPostingDate({...txFor('UTC'),async get(){return{network_id:'3',timezone:'UTC'};}},'2026-09-01T00:00:00Z','2'),e=>e.code==='NETWORK_FORBIDDEN');
});
