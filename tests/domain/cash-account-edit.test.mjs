import test from 'node:test';
import assert from 'node:assert/strict';
import {guardCashAccountPatch} from '../../modules/domain/finance/cash-account-edit.mjs';
import {expenseOrTransfer,postPayment,refundSale} from '../../modules/domain/finance/finance.mjs';
import {Transaction,encode} from '../../modules/domain/store.mjs';
import {definitions} from '../../modules/domain/config.mjs';

const actor={id:'10',networkId:'1',branches:['2','3'],superuser:true};
const row=(recordID,values={})=>({recordID:String(recordID),network_id:'1',revision:1,...values});
const current=row('40',{branch_id:'2',currency:'RUB',opening_balance_minor:'100000',opening_balance_at:'2019-01-01T00:00:00.000Z',active:true});
const changes={branch_id:'3',currency:'USD',opening_balance_minor:'200000',opening_balance_at:'2020-01-01T00:00:00.000Z'};
const occurredAt='2020-06-01T10:00:00.000Z';

class MemoryTx{
 constructor(){
  this.networkId='1';this.operationId='90';this.counter=1000;this.events=[];
  this.data=Object.fromEntries(Object.keys(definitions).map(handle=>[handle,[]]));
  Object.assign(this.data,{
   cash_accounts:[structuredClone(current),row('41',{...current,recordID:'41',branch_id:'3',opening_balance_minor:'0'})],
   networks:[{recordID:'1',base_currency:'RUB'}],clients:[row('5',{active:true})],
   branches:[row('2',{timezone:'Europe/Moscow'}),row('3',{timezone:'Europe/Moscow'})],
   finance_categories:[row('50',{active:true,kind:'income'}),row('51',{active:true,kind:'expense'}),row('52',{active:true,kind:'transfer'}),row('53',{active:true,kind:'expense',is_payroll:true})],
   sales_policies:[row('70',{publication_state:'published',effective_from:'2000-01-01T00:00:00.000Z',repayment_branch_mode:'network',allocation_order_json:['due_at'],allow_new_advance_with_debt:true})],
  });
 }
 async get(handle,id,options={}){
  this.events.push({type:'get',handle,id:String(id),options});
  const record=this.data[handle].find(record=>record.recordID===String(id));
  if(!record)throw Object.assign(new Error('Missing fixture record'),{code:'NOT_FOUND'});
  return structuredClone(record);
 }
 async list(handle,{where={},limit=1000}={}){
  this.events.push({type:'list',handle,where,limit});
  return structuredClone(this.data[handle].filter(record=>record.network_id===this.networkId&&Object.entries(where).every(([key,value])=>String(record[key])===String(value))).slice(0,limit));
 }
 async lock(key){this.events.push({type:'lock',key});}
 async create(handle,fields){
  for(const key of Object.keys(fields))assert.ok(definitions[handle].fields.some(field=>field.name===key),`Unknown field ${handle}.${key}`);
  for(const field of definitions[handle].fields.filter(field=>field.required&&field.name!=='network_id'))assert.ok(fields[field.name]!==undefined&&fields[field.name]!==null,`Required field ${handle}.${field.name}`);
  const result=row(++this.counter,fields);this.data[handle].push(result);this.events.push({type:'create',handle,id:result.recordID});return structuredClone(result);
 }
 async update(handle,id,patch){
  const record=this.data[handle].find(record=>record.recordID===String(id));
  assert.ok(record);Object.assign(record,patch,{revision:record.revision+1});return structuredClone(record);
 }
}

test('posted cash history protects every opening, currency and branch field in both transfer directions',async t=>{
 for(const [name,movement]of [
  ['receipt',{kind:'receipt',cash_account_id:'40'}],
  ['refund',{kind:'refund',cash_account_id:'40'}],
  ['expense',{kind:'expense',cash_account_id:'40'}],
  ['outgoing transfer',{kind:'transfer',cash_account_id:'40',destination_account_id:'41'}],
  ['incoming transfer only',{kind:'transfer',cash_account_id:'41',destination_account_id:'40'}],
 ])await t.test(name,async()=>{
  const tx=new MemoryTx();
  // Even a fact before the opening cutover must retain its original account.
  tx.data.money_movements.push(row('91',{state:'posted',occurred_at:'2018-01-01T00:00:00.000Z',...movement}));
  for(const [field,value]of Object.entries(changes))await assert.rejects(
   guardCashAccountPatch(tx,current,{[field]:value}),
   error=>error.code==='CASH_ACCOUNT_HAS_MOVEMENTS'&&error.status===409,
  );
  assert.equal(tx.events.some(event=>event.type==='create'),false);
 });
});

test('posted history also prevents clearing an opening or changing fields alongside a harmless name',async()=>{
 const tx=new MemoryTx();tx.data.money_movements.push(row('91',{state:'posted',cash_account_id:'40'}));
 for(const field of Object.keys(changes))await assert.rejects(guardCashAccountPatch(tx,current,{name:'Новое название',[field]:null}),error=>error.code==='CASH_ACCOUNT_HAS_MOVEMENTS');
});

test('name and activity remain editable, and unchanged protected values are accepted',async()=>{
 const tx=new MemoryTx();tx.data.money_movements.push(row('91',{state:'posted',cash_account_id:'40'}));
 await guardCashAccountPatch(tx,current,{name:'Новое название',active:false,...Object.fromEntries(Object.keys(changes).map(key=>[key,current[key]]))});
 assert.deepEqual(tx.events,[]);
 await guardCashAccountPatch(tx,{...current,opening_balance_at:undefined},{opening_balance_at:null});
 assert.deepEqual(tx.events,[]);
});

test('renaming accepts equivalent numeric and string opening amounts without reading history',async()=>{
 const tx=new MemoryTx();tx.data.money_movements.push(row('91',{state:'posted',cash_account_id:'40'}));
 await guardCashAccountPatch(tx,current,{name:'Новое название',opening_balance_minor:100000});
 await guardCashAccountPatch(tx,{...current,opening_balance_minor:100000},{name:'Новое название',opening_balance_minor:'100000'});
 assert.deepEqual(tx.events,[]);
});

test('renaming accepts the same opening instant with or without zero milliseconds without reading history',async()=>{
 const tx=new MemoryTx();tx.data.money_movements.push(row('91',{state:'posted',cash_account_id:'40'}));
 const short='2019-01-01T00:00:00Z',canonical='2019-01-01T00:00:00.000Z';
 await guardCashAccountPatch(tx,{...current,opening_balance_at:short},{name:'Новое название',opening_balance_at:canonical});
 await guardCashAccountPatch(tx,{...current,opening_balance_at:canonical},{name:'Новое название',opening_balance_at:short});
 assert.deepEqual(tx.events,[]);
});

test('accounts without posted history can be configured; unrelated, other-network and draft facts do not freeze them',async()=>{
 const tx=new MemoryTx();tx.data.money_movements.push(
  row('91',{state:'posted',cash_account_id:'99',destination_account_id:'98'}),
  row('92',{network_id:'9',state:'posted',cash_account_id:'40'}),
  row('93',{state:'draft',cash_account_id:'40',destination_account_id:'40'}),
 );
 await guardCashAccountPatch(tx,current,changes);
 assert.deepEqual(tx.events.map(event=>event.where),[
  {cash_account_id:'40',state:'posted'},
  {destination_account_id:'40',state:'posted'},
 ]);
});

test('failure to read either side of cash history fails closed',async t=>{
 for(const field of ['cash_account_id','destination_account_id'])await t.test(field,async()=>{
  const failure=new Error('History unavailable');
  const tx={async list(_handle,{where}){if(Object.hasOwn(where,field))throw failure;return[];}};
  await assert.rejects(guardCashAccountPatch(tx,current,changes),error=>error===failure);
 });
});

test('store emits share/update/nowait row locks without dropping network validation',async()=>{
 const sql=[],registry={namespaceID:'9',modules:{cash_accounts:{moduleID:'8'}}};
 const client={async query(text,args){sql.push({text,args});return{rows:[{id:'40',revision:1,values:encode('cash_accounts',current)}]};}};
 const tx=new Transaction(client,registry,{networkId:'1'});
 for(const [lock,suffix]of [['share',/FOR SHARE\s*$/],[true,/FOR UPDATE\s*$/],['nowait',/FOR UPDATE NOWAIT\s*$/],[false,/deleted_at IS NULL\s*$/]]){
  assert.equal((await tx.get('cash_accounts','40',{lock})).branch_id,'2');
  assert.match(sql.at(-1).text,suffix);assert.deepEqual(sql.at(-1).args,['40','8','9']);
 }
 const foreign=new Transaction(client,registry,{networkId:'7'});
 await assert.rejects(foreign.get('cash_accounts','40',{lock:'share'}),error=>error.code==='NETWORK_FORBIDDEN');
});

function assertProtectedBeforePosting(tx,accountIds){
 const posted=tx.events.findIndex(event=>event.type==='create'&&event.handle==='money_movements');
 assert.ok(posted>=0,'the scenario must actually post a money movement');
 for(const id of accountIds){
  const reads=tx.events.slice(0,posted).filter(event=>event.type==='get'&&event.handle==='cash_accounts'&&event.id===id);
  assert.ok(reads.length>0,`Account ${id} read before posting`);
  assert.equal(reads[0].options.lock,'share',`Account ${id} stays stable through posting`);
 }
}

test('receipt and expense freeze the account only after actual successful posting',async t=>{
 for(const mode of ['receipt','expense'])await t.test(mode,async()=>{
  const tx=new MemoryTx();await guardCashAccountPatch(tx,current,{opening_balance_minor:'200000'});
  const result=mode==='receipt'
   ?await postPayment(tx,actor,{clientId:'5',cashAccountId:'40',categoryId:'50',amountMinor:'1000',occurredAt})
   :await expenseOrTransfer(tx,actor,{mode:'expense',cashAccountId:'40',categoryId:'51',amountMinor:'1000',occurredAt});
  assert.equal(result.movement.cash_account_id,'40');assert.equal(result.movement.cash_branch_id,'2');
  assertProtectedBeforePosting(tx,['40']);
  await assert.rejects(guardCashAccountPatch(tx,current,{branch_id:'3'}),error=>error.code==='CASH_ACCOUNT_HAS_MOVEMENTS');
 });
});

test('transfer refuses a closed local day at the receiving branch before writing',async()=>{
 const tx=new MemoryTx();
 tx.data.branches.find(branch=>branch.recordID==='2').timezone='Europe/Moscow';
 tx.data.branches.find(branch=>branch.recordID==='3').timezone='America/Los_Angeles';
 tx.data.payroll_periods.push(row('95',{state:'closed',period_from:'2026-10-01',period_to:'2026-10-31'}));
 await assert.rejects(expenseOrTransfer(tx,actor,{mode:'transfer',cashAccountId:'40',destinationAccountId:'41',categoryId:'52',amountMinor:'1000',occurredAt:'2026-11-01T00:30:00Z'}),error=>error.code==='PERIOD_CLOSED');
 assert.equal(tx.events.some(event=>event.type==='create'),false);
});

test('successful transfer holds both account definitions and freezes the receiving account without outgoing history',async()=>{
 const tx=new MemoryTx();
 const {movement}=await expenseOrTransfer(tx,actor,{mode:'transfer',cashAccountId:'40',destinationAccountId:'41',categoryId:'52',amountMinor:'1000',occurredAt});
 assert.equal(movement.cash_account_id,'40');assert.equal(movement.destination_account_id,'41');assert.equal(movement.cash_branch_id,'2');
 assertProtectedBeforePosting(tx,['40','41']);
 assert.equal(tx.data.money_movements.some(movement=>movement.cash_account_id==='41'),false);
 for(const account of tx.data.cash_accounts)await assert.rejects(guardCashAccountPatch(tx,account,{currency:'USD'}),error=>error.code==='CASH_ACCOUNT_HAS_MOVEMENTS');
});

test('paid retail refund protects its account before returning money',async()=>{
 const tx=new MemoryTx();
 tx.data.sales.push(row('31',{client_id:'5',branch_id:'2',accounting_policy_id:'32',state:'posted',total_minor:'1000'}));
 tx.data.accounting_policies.push(row('32',{refund_rules_json:{allowUnconsumed:true}}));
 tx.data.sale_items.push(row('33',{sale_id:'31',kind:'retail',quantity:'1',final_amount_minor:'1000'}));
 tx.data.receivables.push(row('34',{client_id:'5',sale_item_id:'33',origin_branch_id:'2',amount_minor:'1000',allocated_minor:'1000',cancelled_minor:'0',outstanding_minor:'0',due_at:occurredAt}));
 tx.data.payment_allocations.push(row('35',{money_movement_id:'36',receivable_id:'34',amount_minor:'1000'}));
 tx.data.money_movements.push(row('36',{kind:'receipt',state:'posted',cash_account_id:'40',cash_branch_id:'2',client_id:'5',amount_minor:'1000',occurred_at:occurredAt}));
 const result=await refundSale(tx,actor,{saleId:'31',cashAccountId:'40',categoryId:'50',reason:'Возврат',items:[{saleItemId:'33',quantity:'1'}]});
 assert.equal(result.movement.kind,'refund');assert.equal(result.movement.amount_minor,'1000');
 assertProtectedBeforePosting(tx,['40']);
});

test('refund checks the cash branch day independently of the sale branch',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-01T00:30:00Z')});
 const tx=new MemoryTx();tx.data.branches[1].timezone='America/Los_Angeles';
 tx.data.payroll_periods.push(row('91',{state:'closed',period_from:'2026-09-01',period_to:'2026-09-30'}));
 tx.data.sales.push(row('31',{client_id:'5',branch_id:'2',accounting_policy_id:'32',state:'posted',total_minor:'1000'}));
 tx.data.accounting_policies.push(row('32',{refund_rules_json:{allowUnconsumed:true}}));
 tx.data.sale_items.push(row('33',{sale_id:'31',kind:'retail',quantity:'1',final_amount_minor:'1000'}));
 tx.data.receivables.push(row('34',{client_id:'5',sale_item_id:'33',origin_branch_id:'2',amount_minor:'1000',allocated_minor:'1000',cancelled_minor:'0',outstanding_minor:'0',due_at:occurredAt}));
 tx.data.payment_allocations.push(row('35',{money_movement_id:'36',receivable_id:'34',amount_minor:'1000'}));
 tx.data.money_movements.push(row('36',{kind:'receipt',state:'posted',cash_account_id:'40',cash_branch_id:'2',client_id:'5',amount_minor:'1000',occurred_at:occurredAt}));
 await assert.rejects(refundSale(tx,actor,{saleId:'31',cashAccountId:'41',categoryId:'50',reason:'Возврат',items:[{saleItemId:'33',quantity:'1'}]}),e=>e.code==='PERIOD_CLOSED');
 assert.equal(tx.events.some(event=>event.type==='create'),false);
});

test('salary payout uses the same protected account contract through WF-30',async()=>{
 const tx=new MemoryTx();
 tx.data.payroll_periods.push(row('60',{state:'closed',active_run_id:'61',period_from:'2019-12-01',period_to:'2019-12-31'}));
 tx.data.payroll_runs.push(row('61',{period_id:'60',state:'succeeded',total_minor:'1000'}));
 tx.data.payroll_lines.push(row('62',{payroll_run_id:'61',employee_id:'7',branch_id:'2',amount_minor:'1000'}));
 tx.data.employees.push(row('7',{status:'active'}));
 const result=await expenseOrTransfer(tx,actor,{mode:'payroll_payout',periodId:'60',runId:'61',employeeId:'7',cashAccountId:'40',categoryId:'53',amountMinor:'1000',occurredAt});
 assert.equal(result.movement.expense_id,result.expense.recordID);assert.equal(result.movement.cash_branch_id,'2');assert.equal(result.remainingMinor,'0');
 assertProtectedBeforePosting(tx,['40']);
 await assert.rejects(guardCashAccountPatch(tx,current,{opening_balance_minor:'0'}),error=>error.code==='CASH_ACCOUNT_HAS_MOVEMENTS');
});
