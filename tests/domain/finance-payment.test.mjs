import test from 'node:test';
import assert from 'node:assert/strict';
import {postPayment,expenseOrTransfer} from '../../modules/domain/finance/finance.mjs';

const actor={id:'10',networkId:'1',branches:['2','3'],superuser:true};
const row=(recordID,fields)=>({recordID,network_id:'1',...fields});

function fixture(visitChanges={},saleChanges={}){
 const records={
  networks:[{recordID:'1',base_currency:'RUB'}],
  branches:[row('2',{timezone:'Europe/Moscow'}),row('3',{timezone:'Europe/Moscow'})],
  clients:[row('5',{active:true})],
  cash_accounts:[row('20',{active:true,branch_id:'2',currency:'RUB'})],
  finance_categories:[row('30',{active:true,kind:'income'})],
  sales_policies:[row('40',{publication_state:'published',effective_from:'2000-01-01T00:00:00Z',allocation_order_json:['due_at'],repayment_branch_mode:'network',allow_new_advance_with_debt:true})],
  visits:[row('70',{client_id:'5',branch_id:'2',...visitChanges})],
  sales:[row('80',{client_id:'5',branch_id:'2',visit_id:'70',...saleChanges})],
 };
 const tx={networkId:'1',operationId:'90',writes:[],
  async get(handle,id){const found=records[handle]?.find(record=>record.recordID===String(id));if(!found)throw Object.assign(new Error('Запись не найдена'),{code:'NOT_FOUND'});return found;},
  async list(handle,{where={}}={}){return(records[handle]??[]).filter(record=>Object.entries(where).every(([key,value])=>String(record[key])===String(value)));},
  async lock(){},
  async create(handle){this.writes.push(handle);throw new Error('Проведение не должно начаться');},
 };
 return tx;
}

const payment={clientId:'5',cashAccountId:'20',categoryId:'30',amountMinor:'1000',visitId:'70'};

test('expense and transfer reject even a near-future posting before writing',async()=>{
 for(const mode of ['expense','transfer']){
  const tx=fixture();
  await assert.rejects(expenseOrTransfer(tx,actor,{mode,cashAccountId:'20',categoryId:'30',amountMinor:'100',occurredAt:new Date(Date.now()+30000).toISOString()}),error=>error.code==='FUTURE_POSTING_FORBIDDEN');
  assert.deepEqual(tx.writes,[]);
 }
});

test('WF-09 rejects unrelated visit references before posting money',async t=>{
 for(const {name,visit,sale,request,code}of [
  {name:'another client',visit:{client_id:'6'},code:'VISIT_PAYMENT_MISMATCH'},
  {name:'another cash branch',visit:{branch_id:'3'},code:'VISIT_PAYMENT_MISMATCH'},
  {name:'another network',visit:{network_id:'2'},code:'NETWORK_FORBIDDEN'},
  {name:'nonexistent visit',request:{visitId:'71'},code:'NOT_FOUND'},
  {name:'sale linked to another visit',sale:{visit_id:'71'},request:{saleId:'80'},code:'SALE_VISIT_MISMATCH'},
 ])await t.test(name,async()=>{
  const tx=fixture(visit,sale);
  await assert.rejects(postPayment(tx,actor,{...payment,...request}),error=>error.code===code);
  assert.deepEqual(tx.writes,[]);
 });
});
