import test from 'node:test';
import assert from 'node:assert/strict';
import {requirePayrollVisitPayment as verify} from '../../modules/domain/payroll/payroll-payment-proof.mjs';

const row=(recordID,data)=>({recordID,network_id:'1',...data});
const args={network:'1',branch:'2',client:'3',delivery:{visit_id:'4',visit_item_id:'5',service_id:'6',sale_item_id:'7'},item:{sale_item_id:'7',final_amount_minor:'10000'}};
function fixture() {
  const t='2026-01-01T10:00:00Z';return {
    sales:[row('8',{state:'posted',client_id:'3',branch_id:'2',visit_id:'4'})],
    sale_items:[row('7',{sale_id:'8',kind:'service',service_id:'6',final_amount_minor:'10000'})],
    receivables:[row('9',{sale_item_id:'7',client_id:'3',origin_branch_id:'2',amount_minor:'10000',allocated_minor:'6000',certificate_covered_minor:'4000',cancelled_minor:'0',outstanding_minor:'0'})],
    money_movements:[row('10',{client_id:'3',visit_id:'4',sale_id:'8',cash_branch_id:'2',cash_account_id:'20',kind:'receipt',state:'posted',amount_minor:'6000',occurred_at:t,posted_at:t})],
    payment_allocations:[row('11',{receivable_id:'9',money_movement_id:'10',amount_minor:'6000',allocated_at:t})],
    client_products:[row('12',{kind:'certificate',client_id:'3'})],client_product_units:[row('13',{client_product_id:'12',unit_kind:'money',issued_minor:'5000',remaining_minor:'1000'})],
    product_movements:[row('14',{unit_id:'13',kind:'issue',amount_minor:'5000',occurred_at:t}),row('15',{unit_id:'13',kind:'consume',amount_minor:'4000',certificate_allocation_id:'16',operation_id:'17',occurred_at:t})],
    certificate_allocations:[row('16',{client_id:'3',branch_id:'2',unit_id:'13',product_movement_id:'15',receivable_id:'9',amount_minor:'4000',allocated_at:t,operation_id:'17'})],refunds:[],refund_items:[],service_deliveries:[]};
}
const fails=data=>assert.throws(()=>verify(data,args),{code:'PAYROLL_VISIT_PAYMENT_UNCONFIRMED'});
function reverseAndRepay(data) {
  const t='2026-01-02T10:00:00Z';
  data.money_movements.push(row('30',{client_id:'3',visit_id:'4',sale_id:'8',cash_branch_id:'2',cash_account_id:'20',kind:'refund',state:'posted',reverses_id:'10',operation_id:'31',amount_minor:'6000',occurred_at:t,posted_at:t}),row('32',{client_id:'3',visit_id:'4',sale_id:'8',cash_branch_id:'2',cash_account_id:'20',kind:'receipt',state:'posted',amount_minor:'6000',occurred_at:t,posted_at:t}));
  data.payment_allocations.push(row('33',{receivable_id:'9',money_movement_id:'10',amount_minor:'6000',reverses_id:'11',operation_id:'31',allocated_at:t}),row('34',{receivable_id:'9',money_movement_id:'32',amount_minor:'6000',allocated_at:t}));
}
test('cash plus certificate covers the exact sale without creating any records',()=>{const data=fixture(),before=structuredClone(data);verify(data,args);assert.deepEqual(data,before);});
test('full payment reversal followed by a new payment is reconciled',()=>{const data=fixture();reverseAndRepay(data);verify(data,args);});
test('payment reversal without replacement remains unpaid',()=>{const data=fixture();reverseAndRepay(data);data.money_movements.pop();data.payment_allocations.pop();data.receivables[0].allocated_minor='0';data.receivables[0].outstanding_minor='6000';fails(data);});
test('a posted receipt reversal without its allocation cannot be hidden by the old balance',()=>{const data=fixture();reverseAndRepay(data);data.payment_allocations=[];data.payment_allocations.push(row('11',{receivable_id:'9',money_movement_id:'10',amount_minor:'6000',allocated_at:'2026-01-01T10:00:00Z'}));data.money_movements.pop();fails(data);});
test('mismatched certificate identity, movement, coverage and capacity fail closed',()=>{
  for(const change of [
    d=>{d.client_products[0].client_id='99';},d=>{d.certificate_allocations[0].branch_id='99';},
    d=>{d.certificate_allocations[0].receivable_id='99';},d=>{d.product_movements[1].certificate_allocation_id='99';},
    d=>{d.product_movements[1].operation_id='99';},d=>{d.product_movements[1].amount_minor='3999';},
    d=>{d.receivables[0].certificate_covered_minor='3999';},d=>{d.client_product_units[0].remaining_minor='0';},
    d=>{d.product_movements.push(row('40',{unit_id:'13',kind:'restore',amount_minor:'1'}));},
    d=>{d.certificate_allocations[0].network_id='99';},d=>{d.certificate_allocations[0].allocated_at='2999-01-01T00:00:00Z';},
  ]) {const data=fixture();change(data);fails(data);}
});
test('forged, partial or unrelated payment reversals cannot justify repayment',()=>{
  for(const change of [
    d=>{d.money_movements[1].amount_minor='5999';},d=>{d.money_movements[1].client_id='99';},
    d=>{d.money_movements[1].cash_account_id='99';},d=>{d.money_movements[1].visit_id='99';},
    d=>{d.payment_allocations[1].amount_minor='5999';},d=>{d.payment_allocations[1].operation_id='99';},
    d=>{d.money_movements[1].state='draft';},d=>{d.payment_allocations[2].amount_minor='5999';},
    d=>{delete d.money_movements[1].posted_at;},d=>{d.money_movements[1].affects_client_balance=false;},
  ]) {const data=fixture();reverseAndRepay(data);change(data);fails(data);}
});
