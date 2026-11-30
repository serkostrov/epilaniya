import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,row} from './payroll-crm-fixture.mjs';
import {previewCrmPayroll} from '../../modules/domain/reporting/reporting.mjs';
import {buildCrmYclientsPayroll} from '../../modules/domain/payroll/payroll-crm-facts.mjs';
import {payrollPreviewFactsHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';

const error=code=>value=>value.code===code;

test('native delivery pays performer on local visit day, goods pay seller; bookings and receipts add no reward',async()=>{
 const f=await fixture();f.service();f.goods();f.data.visits.push(row('booked',{employee_id:'30',branch_id:'20',starts_at:'2026-10-07T10:00:00Z'}));f.data.money_movements.push(row('receipt',{state:'posted',kind:'receipt',amount_minor:'999999'}));
 const before=structuredClone(f.data),result=f.calculate();assert.equal(result.total_minor,'1500');assert.equal(result.lines.length,2);assert.deepEqual(result.lines.map(line=>line.parameters_snapshot_json.workDate),['2026-10-05','2026-10-06']);assert.equal(result.lines[0].component_id,undefined);assert.equal(result.lines[0].parameters_snapshot_json.rule.source_rule_id,'300');assert.deepEqual(f.data,before);
});
test('booked visits alone leave one explainable zero marker',async()=>{
 const f=await fixture();f.data.visits.push(row('booked',{employee_id:'30',branch_id:'20',starts_at:'2026-10-07T10:00:00Z'}));const result=f.calculate();assert.equal(result.total_minor,'0');assert.equal(result.lines.length,1);assert.equal(result.lines[0].source_entity,'employee_motivation');assert.equal(result.lines[0].parameters_snapshot_json.noFact,true);
});
test('one exact source item exception proves category without matching a display label',async()=>{
 const f=await fixture(rule=>{rule.services.exceptions=[{categoryId:'900',itemId:'700',reward:{type:'percentage',rateBps:'2500'}}];});f.service();assert.equal(f.calculate().total_minor,'2500');assert.equal(f.calculate().lines[0].parameters_snapshot_json.fact.sourceCategoryId,'900');
});
test('category fallback and conflicting item categories fail closed',async()=>{
 const f=await fixture(rule=>{rule.services.exceptions=[{categoryId:'900',itemId:'0',reward:{type:'percentage',rateBps:'2500'}}];});f.service();assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_REQUIRED'));
 const other=await fixture(rule=>{rule.services.exceptions=['900','901'].map(categoryId=>({categoryId,itemId:'700',reward:{type:'percentage',rateBps:'2500'}}));});other.service();assert.throws(other.calculate,error('PAYROLL_SOURCE_CATEGORY_AMBIGUOUS'));
});
test('branch category aliases enable exact category fallback for services and goods and freeze their proof references',async()=>{
 const f=await fixture(rule=>{rule.services.exceptions=[{categoryId:'900',itemId:'0',reward:{type:'percentage',rateBps:'2500'}}];rule.goods.exceptions=[{categoryId:'901',itemId:'0',reward:{type:'percentage',rateBps:'1500'}}];});f.service();f.goods();
 f.data.external_ids.push(row('category-service',{source_system:'yclients',source_tenant:'200',entity_kind:'payroll_service_categories',target_module:'services',target_record_id:'70',external_id:'700:900'}),row('category-goods',{source_system:'yclients',source_tenant:'200',entity_kind:'payroll_goods_categories',target_module:'retail_items',target_record_id:'80',external_id:'800:901'}));
 const result=f.calculate();assert.equal(result.total_minor,'4000');assert.ok(result.lines[0].parameters_snapshot_json.sources.some(source=>source.entity==='external_ids'&&source.id==='category-service'));assert.ok(result.lines[1].parameters_snapshot_json.sources.some(source=>source.entity==='external_ids'&&source.id==='category-goods'));
 f.data.external_ids.find(row=>row.recordID==='category-service').source_tenant='foreign';assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_REQUIRED'));
});
test('foreign, malformed, duplicated or conflicting category proofs cannot choose a reward',async()=>{
 const f=await fixture(rule=>{rule.services.exceptions=[{categoryId:'900',itemId:'700',reward:{type:'percentage',rateBps:'2500'}}];});f.service();
 const category=row('category',{source_system:'yclients',source_tenant:'200',entity_kind:'payroll_service_categories',target_module:'services',target_record_id:'70',external_id:'700:901'});f.data.external_ids.push(category);assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_CONFLICT'));
 category.external_id='701:900';assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_REQUIRED'));category.external_id='700:900';category.network_id='2';assert.throws(f.calculate,error('NETWORK_FORBIDDEN'));category.network_id='1';f.data.external_ids.push({...category,recordID:'duplicate'});assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_AMBIGUOUS'));
});
test('goods use exact existing WF-36 category metadata and reject foreign or conflicting provenance',async()=>{
 const f=await fixture(rule=>{rule.goods.exceptions=[{categoryId:'901',itemId:'0',reward:{type:'percentage',rateBps:'1500'}}];});f.goods();const item=f.data.retail_items[0];item.source_category_tenant='200';item.source_category_id='901';assert.equal(f.calculate().total_minor,'1500');
 item.source_category_tenant='201';assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_REQUIRED'));item.source_category_tenant='200';item.source_category_id='bad';assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_REQUIRED'));item.source_category_id='901';
 f.data.external_ids.push(row('category-goods',{source_system:'yclients',source_tenant:'200',entity_kind:'payroll_goods_categories',target_module:'retail_items',target_record_id:'80',external_id:'800:999'}));assert.throws(f.calculate,error('PAYROLL_SOURCE_CATEGORY_CONFLICT'));
});
test('aliases require exact source tenant, and global catalog aliases require a branch-bound offer',async()=>{
 const f=await fixture();f.service();const mapping=f.data.external_ids.find(row=>row.entity_kind==='services');mapping.source_tenant='foreign';assert.throws(f.calculate,error('PAYROLL_SOURCE_MAPPING_REQUIRED'));
 mapping.source_tenant='epilaniya-catalog-20260925';assert.throws(f.calculate,error('PAYROLL_SOURCE_MAPPING_REQUIRED'));
 f.data.service_offers.push(row('offer',{service_id:'70',branch_id:'20'}));f.data.external_ids.push(row('offer-alias',{source_system:'yclients',source_tenant:'epilaniya-catalog-20260925',entity_kind:'service_offers',target_module:'service_offers',target_record_id:'offer',external_id:'200:700'}));assert.equal(f.calculate().total_minor,'1000');f.data.service_offers[0].branch_id='21';assert.throws(f.calculate,error('SOURCE_TENANT_MISMATCH'));
});
test('numeric group service aliases require their own branch offer provenance',async()=>{
 const f=await fixture();f.service();const mapping=f.data.external_ids.find(row=>row.entity_kind==='services');mapping.source_tenant='624783';
 f.data.service_offers.push(row('offer',{service_id:'70',branch_id:'20'}));const offerAlias=row('offer-alias',{source_system:'yclients',source_tenant:'624783',entity_kind:'service_offers',target_module:'service_offers',target_record_id:'offer',external_id:'200:700'});f.data.external_ids.push(offerAlias);assert.equal(f.calculate().total_minor,'1000');offerAlias.source_tenant='epilaniya-catalog-20260925';assert.throws(f.calculate,error('PAYROLL_SOURCE_MAPPING_REQUIRED'));
});
test('claimed graph hashes cannot conceal altered rule, scheme or assignment',async()=>{
 for(const kind of ['rule','scheme','assignment']){const f=await fixture();f.service();if(kind==='rule')f.data.payroll_rules[0].rule_json.services.defaultReward.rateBps='9900';if(kind==='scheme')f.options.scheme.source_scheme_json.name='Changed';if(kind==='assignment')f.options.assignment.valid_from='2026-01-02';assert.throws(f.calculate,error(kind==='rule'?'SOURCE_RULE_CHANGED':kind==='scheme'?'SOURCE_SCHEME_CHANGED':'SOURCE_GRAPH_PROOF_REQUIRED'));}
});
test('pre-capture period and foreign network delivery cannot produce a payroll',async()=>{
 const f=await fixture();f.service();f.options.from='2026-10-01';assert.throws(f.calculate,error('SCHEME_PERIOD_MISMATCH'));f.options.from='2026-10-02';f.data.service_deliveries[0].network_id='2';assert.throws(f.calculate,error('NETWORK_FORBIDDEN'));
});
test('duplicate native deliveries and duplicate item aliases are rejected',async()=>{
 const f=await fixture();f.service();f.data.service_deliveries.push({...f.data.service_deliveries[0],recordID:'101'});assert.throws(f.calculate,error('DUPLICATE_PAYROLL_FACT'));
 f.data.service_deliveries.pop();f.alias('services','70','701');assert.throws(f.calculate,error('PAYROLL_SOURCE_MAPPING_REQUIRED'));
});
test('native discount reduces only enabled bases; missing cost or VAT is never fabricated zero',async()=>{
 const f=await fixture(rule=>{rule.deductions.discount=true;rule.deductions.cashback=true;rule.deductions.promotionDiscount=true;});f.service();Object.assign(f.data.visit_items[0],{discount_bps:'1000',final_amount_minor:'9000'});assert.equal(f.calculate().total_minor,'900');
 const cost=await fixture(rule=>{rule.deductions.goodsCost=true;});cost.goods();assert.throws(cost.calculate,error('MISSING_FACT_INPUT'));
 const vat=await fixture(rule=>{rule.deductions.serviceVat=true;});vat.service();assert.throws(vat.calculate,error('MISSING_FACT_INPUT'));
});
test('same-period delivery reversal negates exact original reward, and duplicate/prior-period reversals fail',async()=>{
 const f=await fixture();const original=f.service();f.data.service_deliveries.push(row('101',{...original,recordID:'101',occurred_at:'2026-10-13T10:00:00Z',reverses_id:'100'}));assert.equal(f.calculate().total_minor,'0');assert.deepEqual(f.calculate().lines.map(line=>line.amount_minor),['1000','-1000']);
 f.data.service_deliveries.push({...f.data.service_deliveries[1],recordID:'102'});assert.throws(f.calculate,error('DUPLICATE_PAYROLL_REVERSAL'));f.data.service_deliveries.pop();f.data.visits[0].starts_at='2026-09-30T10:00:00Z';assert.throws(f.calculate,error('PAYROLL_PRIOR_PERIOD_ADJUSTMENT_REQUIRED'));
});
test('partial goods refunds preserve original reward rounding and exact full reversal',async()=>{
 const f=await fixture();f.goods('3','10');f.data.refunds.push(row('90',{sale_id:'81',branch_id:'20',state:'posted',approved_at:'2026-10-10T10:00:00Z'}));for(const id of ['91','92','93'])f.data.refund_items.push(row(id,{refund_id:'90',sale_item_id:'82',quantity:'1',refund_minor:'10',cancel_obligation_minor:'0'}));
 assert.equal(f.calculate().total_minor,'0');assert.deepEqual(f.calculate().lines.filter(line=>line.source_entity==='refund_items').map(line=>line.amount_minor),['-1','0','-1']);
 f.data.refund_items.push(row('94',{refund_id:'90',sale_item_id:'82',quantity:'1',refund_minor:'10',cancel_obligation_minor:'0'}));assert.throws(f.calculate,error('REFUND_QUANTITY_EXCESS'));
});
test('retail return needs positive financial value matching WF11 discounted-price rounding and final remainder',async()=>{
 const f=await fixture(rule=>{rule.deductions.discount=true;});f.goods('3','101');Object.assign(f.data.sale_items[0],{discount_bps:'3333',discount_minor:'101',final_amount_minor:'202'});
 f.data.refunds.push(row('90',{sale_id:'81',branch_id:'20',state:'posted',approved_at:'2026-10-10T10:00:00Z'}));
 const first=row('91',{refund_id:'90',sale_item_id:'82',quantity:'1',refund_minor:'60',cancel_obligation_minor:'7'}),last=row('92',{refund_id:'90',sale_item_id:'82',quantity:'2',refund_minor:'0',cancel_obligation_minor:'135'});f.data.refund_items.push(first,last);
 let result=f.calculate();assert.equal(result.total_minor,'0');assert.deepEqual(result.lines.map(line=>line.base_minor),['202','-67','-135']);assert.deepEqual(result.lines.map(line=>line.amount_minor),['10','-3','-7']);
 assert.equal(result.lines[2].parameters_snapshot_json.reversal.financialReturnedBeforeMinor,'67');assert.equal(result.lines[2].parameters_snapshot_json.calculation.baseMinor,'-135');
 first.refund_minor='0';first.cancel_obligation_minor='0';assert.throws(f.calculate,error('PAYROLL_REFUND_AMOUNT_MISMATCH'));first.refund_minor='61';first.cancel_obligation_minor='7';assert.throws(f.calculate,error('PAYROLL_REFUND_AMOUNT_MISMATCH'));
 first.refund_minor='60';first.cancel_obligation_minor='7';last.cancel_obligation_minor='134';assert.throws(f.calculate,error('PAYROLL_REFUND_AMOUNT_MISMATCH'));last.cancel_obligation_minor='136';assert.throws(f.calculate,error('PAYROLL_REFUND_AMOUNT_MISMATCH'));
});
function packageUnit(f,{kind='procedure',allocated='10001',issued='3',sellerId='31'}={}){
 if(!f.data.employees.some(employee=>employee.recordID===sellerId))f.data.employees.push(row(sellerId,{status:'active'}));
 f.data.sales.push(row('200',{state:'posted',seller_id:sellerId,branch_id:'20',client_id:'50',sold_at:'2026-10-02T10:00:00Z'}));f.data.sale_items.push(row('201',{sale_id:'200',kind:kind==='procedure'?'package':'certificate',quantity:'1',final_amount_minor:allocated}));f.data.client_products.push(row('202',{client_id:'50',sale_item_id:'201'}));f.data.client_product_units.push(row('203',{client_product_id:'202',unit_kind:kind,service_id:'70',allocated_revenue_minor:allocated,...(kind==='procedure'?{issued_quantity:issued}:{issued_minor:issued})}));
}
test('package consume pays performer from cumulative issued allocation independently of its other seller',async()=>{
 const f=await fixture();packageUnit(f);for(const [id,index] of [['100',0],['101',1],['102',2]]){f.service(id);f.data.visit_items[index].client_product_unit_id='203';f.data.product_movements.push(row(`consume${id}`,{kind:'consume',unit_id:'203',service_delivery_id:id,quantity:'1',occurred_at:`2026-10-0${index+5}T12:00:00Z`}));}
 const result=f.calculate();assert.equal(result.total_minor,'999');assert.deepEqual(result.lines.map(line=>line.parameters_snapshot_json.fact.grossMinor),['3334','3333','3334']);assert.equal(result.lines.length,3);
});
test('positive goods rewards block unmapped package and certificate sales for the selected seller',async()=>{
 for(const kind of ['procedure','money'])for(const variant of ['default','item_exception','category_exception']){
  const f=await fixture(rule=>{
   if(variant!=='default'){rule.goods.defaultReward={type:'percentage',rateBps:'0'};rule.goods.exceptions=[{categoryId:'900',itemId:variant==='item_exception'?'800':'0',reward:{type:'fixed',amountMinor:'100'}}];}
  });packageUnit(f,{kind,sellerId:'30'});
  // Equal numeric IDs and a template alias do not establish source goods identity.
  f.data.sale_items[0].product_template_id='800';f.alias('product_templates','800','800');
  assert.throws(f.calculate,error('PAYROLL_PRODUCT_GOODS_MAPPING_REQUIRED'));
 }
});
test('zero goods rewards permit product sales and keep performer service consumption',async()=>{
 const f=await fixture(rule=>{rule.goods.defaultReward={type:'percentage',rateBps:'0'};rule.goods.exceptions=[{categoryId:'900',itemId:'800',reward:{type:'fixed',amountMinor:'0'}}];});
 packageUnit(f,{sellerId:'30'});f.service();f.data.visit_items[0].client_product_unit_id='203';f.data.product_movements.push(row('consume',{kind:'consume',unit_id:'203',service_delivery_id:'100',quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}));
 const result=f.calculate();assert.equal(result.total_minor,'333');assert.equal(result.lines.length,1);assert.equal(result.lines[0].source_entity,'service_deliveries');
});
test('restored package negates the original reward and cannot be counted twice',async()=>{
 const f=await fixture();packageUnit(f);f.service();f.data.visit_items[0].client_product_unit_id='203';f.data.product_movements.push(row('consume',{kind:'consume',unit_id:'203',service_delivery_id:'100',quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}),row('restore',{kind:'restore',unit_id:'203',quantity:'1',reverses_id:'consume',occurred_at:'2026-10-10T12:00:00Z'}));assert.equal(f.calculate().total_minor,'0');f.data.product_movements.push({...f.data.product_movements[1],recordID:'restore2'});assert.throws(f.calculate,error('INVALID_PRODUCT_REVERSAL'));
});
test('zero-quantity cancel and expiry of an exhausted procedure unit preserve valid consumption payroll',async()=>{
 for(const kind of ['cancel','expire']){
  const f=await fixture();packageUnit(f);for(const [id,index] of [['100',0],['101',1],['102',2]]){f.service(id);f.data.visit_items[index].client_product_unit_id='203';f.data.product_movements.push(row(`consume${id}`,{kind:'consume',unit_id:'203',service_delivery_id:id,quantity:'1',occurred_at:`2026-10-0${index+5}T12:00:00Z`}));}
  const before=f.calculate();f.data.product_movements.push(row('zero',{kind,unit_id:'203',quantity:'0.0000',occurred_at:'2026-10-11T12:00:00Z'}));const after=f.calculate();assert.equal(after.total_minor,before.total_minor);assert.deepEqual(after.lines.map(line=>line.amount_minor),before.lines.map(line=>line.amount_minor));
 }
});
test('a restore cannot reverse another product unit even when its reverses_id names the selected consumption',async()=>{
 const f=await fixture();packageUnit(f);f.service();f.data.visit_items[0].client_product_unit_id='203';f.data.product_movements.push(row('consume',{kind:'consume',unit_id:'203',service_delivery_id:'100',quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}),row('restore',{kind:'restore',unit_id:'different-unit',quantity:'1',reverses_id:'consume',occurred_at:'2026-10-10T12:00:00Z'}));assert.throws(f.calculate,error('INVALID_PRODUCT_REVERSAL'));
});
test('certificate consumption covers the price and package discount ambiguity blocks',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});packageUnit(f,{kind:'money',allocated:'30000',issued:'30000'});f.service();f.data.visit_items[0].client_product_unit_id='203';f.data.product_movements.push(row('consume',{kind:'consume',unit_id:'203',service_delivery_id:'100',amount_minor:'10000',occurred_at:'2026-10-05T12:00:00Z'}));assert.equal(f.calculate().total_minor,'1000');assert.equal(f.calculate().lines[0].parameters_snapshot_json.fact.certificateMinor,'10000');
 const pack=await fixture();packageUnit(pack);pack.service();Object.assign(pack.data.visit_items[0],{client_product_unit_id:'203',discount_bps:'1000',final_amount_minor:'9000'});pack.data.product_movements.push(row('consume',{kind:'consume',unit_id:'203',service_delivery_id:'100',quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}));assert.throws(pack.calculate,error('PAYROLL_PACKAGE_DISCOUNT_UNSUPPORTED'));
});
function modernCertificate(f,amount='10000'){
 f.service();f.data.receivables=[];f.data.certificate_allocations=[];
 f.data.sales.push(row('sale',{state:'posted',branch_id:'20',client_id:'50'}));f.data.sale_items.push(row('sold',{sale_id:'sale',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.visit_items[0].sale_item_id='sold';f.data.service_deliveries[0].sale_item_id='sold';
 f.data.client_products.push(row('cert',{kind:'certificate',client_id:'buyer'}));f.data.client_product_units.push(row('unit',{client_product_id:'cert',unit_kind:'money'}));
 f.data.receivables.push(row('due',{sale_item_id:'sold',client_id:'50',origin_branch_id:'20',amount_minor:'10000',certificate_covered_minor:amount}));
 f.data.product_movements.push(row('move',{unit_id:'unit',kind:'consume',amount_minor:amount,certificate_allocation_id:'alloc',operation_id:'op'}));
 f.data.certificate_allocations.push(row('alloc',{unit_id:'unit',product_movement_id:'move',receivable_id:'due',client_id:'50',branch_id:'20',amount_minor:amount,operation_id:'op'}));
}
test('modern certificate coverage leaves the commission base at the service price',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});modernCertificate(f);assert.equal(f.calculate().total_minor,'1000');
});
test('mixed certificate and cash uses the entire discounted service price',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});
 modernCertificate(f,'66667');
 const at='2026-10-05T09:00:00.000Z';
 Object.assign(f.data.visit_items[0],{base_unit_price_minor:'275000',discount_bps:'2000',final_amount_minor:'220000'});
 Object.assign(f.data.sale_items[0],{final_amount_minor:'220000'});
 Object.assign(f.data.receivables[0],{amount_minor:'220000',allocated_minor:'153333',outstanding_minor:'0'});
 Object.assign(f.data.client_products[0],{client_id:'50'});
 Object.assign(f.data.client_product_units[0],{issued_minor:'100000',remaining_minor:'33333'});
 Object.assign(f.data.certificate_allocations[0],{allocated_at:at});
 Object.assign(f.data.product_movements[0],{occurred_at:at});
 f.data.product_movements.push(row('issue',{unit_id:'unit',kind:'issue',amount_minor:'100000'}));
 f.data.money_movements.push(row('receipt',{state:'posted',kind:'receipt',client_id:'50',occurred_at:at,posted_at:at,amount_minor:'153333'}));
 f.data.payment_allocations=[row('cash',{receivable_id:'due',money_movement_id:'receipt',amount_minor:'153333',allocated_at:at})];
 const [line]=buildCrmYclientsPayroll(f.data,{...f.options,requirePaymentProof:true,paymentAsOf:Date.parse(at)}).lines;
 assert.equal(line.base_minor,'220000');
 assert.equal(line.amount_minor,'22000');
 assert.equal(line.parameters_snapshot_json.priceAfterDiscountMinor,'220000');
 assert.deepEqual(line.parameters_snapshot_json.paymentCoverage,{moneyMinor:'153333',certificateMinor:'66667'});
});
test('installments and partial certificate restores use net coverage without reversing the service',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});modernCertificate(f,'3000');f.data.receivables[0].amount_minor='4000';
 f.data.receivables.push(row('due2',{sale_item_id:'sold',client_id:'50',origin_branch_id:'20',amount_minor:'6000',certificate_covered_minor:'4000'}));
 f.data.product_movements.push(row('move2',{unit_id:'unit',kind:'consume',amount_minor:'5000',certificate_allocation_id:'alloc2',operation_id:'op2'}),row('restore',{unit_id:'unit',kind:'restore',amount_minor:'1000',certificate_allocation_id:'reverse',reverses_id:'move2',operation_id:'op3'}));
 f.data.certificate_allocations.push(row('alloc2',{unit_id:'unit',product_movement_id:'move2',receivable_id:'due2',client_id:'50',branch_id:'20',amount_minor:'5000',operation_id:'op2'}),row('reverse',{unit_id:'unit',product_movement_id:'restore',receivable_id:'due2',client_id:'50',branch_id:'20',amount_minor:'1000',operation_id:'op3',reverses_id:'alloc2'}));
 let result=f.calculate();assert.equal(result.total_minor,'1000');assert.equal(result.lines.length,1);assert.equal(result.lines[0].parameters_snapshot_json.fact.certificateMinor,'7000');
 f.data.service_deliveries.push({...f.data.service_deliveries[0],recordID:'101',reverses_id:'100',occurred_at:'2026-10-13T10:00:00Z'});result=f.calculate();assert.deepEqual(result.lines.map(line=>line.amount_minor),['1000','-1000']);
});
test('modern and legacy links to the same move count once, while distinct coverage conflicts',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});modernCertificate(f,'4000');f.data.product_movements[0].service_delivery_id='100';f.data.visit_items[0].client_product_unit_id='unit';assert.equal(f.calculate().total_minor,'1000');
 f.data.product_movements.push(row('other',{unit_id:'unit',kind:'consume',service_delivery_id:'100',amount_minor:'6000'}));assert.throws(f.calculate,error('PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED'));
});
test('certificate restoration cannot exceed its original allocation',async()=>{
 const f=await fixture();modernCertificate(f,'4000');f.data.receivables[0].certificate_covered_minor='0';
 f.data.product_movements.push(row('restore',{unit_id:'unit',kind:'restore',amount_minor:'4001',certificate_allocation_id:'reverse',reverses_id:'move',operation_id:'op2'}));
 f.data.certificate_allocations.push(row('reverse',{unit_id:'unit',product_movement_id:'restore',receivable_id:'due',client_id:'50',branch_id:'20',amount_minor:'4001',operation_id:'op2',reverses_id:'alloc'}));
 assert.throws(f.calculate,error('PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED'));
});
test('procedure package and modern certificate coverage for one service conflict',async()=>{
 const f=await fixture();modernCertificate(f,'4000');packageUnit(f);f.data.visit_items[0].client_product_unit_id='203';
 f.data.product_movements.push(row('package-consume',{unit_id:'203',kind:'consume',quantity:'1',service_delivery_id:'100',occurred_at:'2026-10-05T12:00:00Z'}));
 assert.throws(f.calculate,error('PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED'));
});
test('invalid modern chains and ambiguous sold items require reconciliation',async()=>{
 const cases=[
  f=>{f.data.certificate_allocations[0].network_id='2';},
  f=>{f.data.certificate_allocations[0].client_id='other';},
  f=>{f.data.receivables[0].origin_branch_id='other';},
  f=>{f.data.receivables[0].certificate_covered_minor='9999';},
  f=>{f.data.receivables[0].amount_minor='9999';},
  f=>{f.data.product_movements[0].service_delivery_id='other';},
  f=>{f.data.certificate_allocations[0].reverses_id='missing';},
  f=>{f.data.sale_items[0].quantity='2';},
  f=>{f.data.visit_items.push({...f.data.visit_items[0],recordID:'other'});},
  f=>{f.data.service_deliveries.push({...f.data.service_deliveries[0],recordID:'other',visit_item_id:'other'});},
 ];
 for(const [i,change] of cases.entries()){const f=await fixture();modernCertificate(f);change(f);assert.throws(f.calculate,error(i===0?'NETWORK_FORBIDDEN':i>=7?'PAYROLL_SOLD_ITEM_RECONCILIATION_REQUIRED':'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED'),`case ${i}`);}
});
test('modern certificate data can arrive through the bearer dependency closure',async()=>{
 const f=await fixture(rule=>{rule.deductions.certificate=true;});modernCertificate(f,'4000');f.data.certificate_dependencies={};for(const handle of ['client_products','client_product_units','product_movements']){f.data.certificate_dependencies[handle]=f.data[handle];f.data[handle]=[];}assert.equal(f.calculate().total_minor,'1000');
});
test('fixed hourly part requires approved actual attendance; planned intervals are not paid',async()=>{
 const f=await fixture(rule=>{rule.salary.fixedMinor='9000';rule.salary.unit='hour';});f.data.work_intervals.push(row('planned',{employee_id:'30',branch_id:'20',kind:'work',starts_at:'2026-10-05T08:00:00Z',ends_at:'2026-10-05T16:00:00Z'}));assert.throws(f.calculate,error('ATTENDANCE_REQUIRED'));
 f.data.attendance_records.push(row('actual',{employee_id:'30',branch_id:'20',work_date:'2026-10-05',hours:'1.5',shifts:'1'}));assert.throws(f.calculate,error('ATTENDANCE_NOT_APPROVED'));f.data.attendance_records[0].approved_by='10';assert.equal(f.calculate().total_minor,'13500');
 f.data.work_intervals.push(row('another-day',{employee_id:'30',branch_id:'20',kind:'work',starts_at:'2026-10-06T08:00:00Z',ends_at:'2026-10-06T16:00:00Z'}));assert.throws(f.calculate,error('ATTENDANCE_INCOMPLETE'));
});

test('unconfirmed payment and attended historical visit produce explicit gaps', async () => {
 const f=await fixture(); f.service();
 Object.assign(f.data.visits[0],{origin:'import',source_legacy_visit_id:'123',state_id:'888'});
 f.data.lifecycle_states=[row('888',{entity_kind:'visit',counts_as_attended:true})];
 const prior=f.tx.list; f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 f.data.payroll_source_snapshots=[row('501',{branch_id:'20',status:'source',period_from:'2026-10-01',period_to:'2026-10-31',coverage_json:{sourceReportedTotalsOnly:true,complete:false,verified:false,factsHash:payrollPreviewFactsHash([]),employeeControls:[{employeeId:'30'}]}})];
 const request={periodFrom:'2026-10-02',periodTo:'2026-10-15',branchIds:['20'],employeeIds:['30']};
 let plan=await previewCrmPayroll(f.tx,f.actor,request);
 assert.equal(plan.lines.length,0);assert.equal(plan.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED');
 f.data.service_deliveries=[];
 plan=await previewCrmPayroll(f.tx,f.actor,request);
 assert.equal(plan.lines.length,0);assert.equal(plan.issues[0].code,'PAYROLL_IMPORTED_DELIVERY_UNCONFIRMED');
});
