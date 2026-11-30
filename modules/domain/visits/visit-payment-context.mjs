import {readVisitBonuses} from './visit-bonuses.mjs';
import {visitQuickPaymentContext} from './visit-quick-payment-context.mjs';
import {requireThat} from '../errors.mjs';
import {requireRecord,readPolicy} from '../access/auth.mjs';
import {readRecord,readRecords} from '../read-query.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {integer} from '../math.mjs';
import {readClientCreditAmount} from '../finance/client-credit.mjs';
import {deriveVisitProcedureCoverage} from './visit-procedure-coverage.mjs';
import {deriveServiceCompletion} from './visit-service-completion-context.mjs';
import {verifySourceOpeningProduct,sourceOpeningServiceAllowed} from '../imports/source-opening-product.mjs';

export function parseVisitPaymentContextQuery(params){
 const keys=[...params.keys()];
 requireThat(keys.length===1&&keys[0]==='networkId','INVALID_QUERY','Передайте только networkId',422);
}
export function eligibleExistingVisitCredit(movements,allocations,branchId,branchMode){
 requireThat(['any_branch','origin_branch'].includes(branchMode),'INVALID_POLICY','Не задано правило зачёта аванса',409);
 const eligible=movements.filter(row=>row.state==='posted'&&row.affects_client_balance!==false);
 const refunds=new Set(eligible.filter(row=>row.kind==='refund').map(row=>row.operation_id));
 return eligible.filter(row=>row.kind==='receipt'&&(branchMode!=='origin_branch'||row.cash_branch_id===branchId)).reduce((total,row)=>{
  const entries=allocations.filter(entry=>entry.money_movement_id===row.recordID);
  const net=entries.reduce((sum,entry)=>sum+(entry.reverses_id?-1n:1n)*integer(entry.amount_minor),0n);
  const returned=entries.filter(entry=>entry.reverses_id&&refunds.has(entry.operation_id)).reduce((sum,entry)=>sum+integer(entry.amount_minor),0n);
  const available=integer(row.amount_minor)-net-returned;
  requireThat(available>=0n,'CREDIT_RECONCILIATION_REQUIRED','Аванс клиента требует сверки',409);
  return total+available;
 },0n);
}
export async function scopedRows(tx,actor,module,filters,readPage){
 const rows=[],seen=new Set(),cursors=new Set();let cursor;
 do{
  const params=new URLSearchParams({networkId:actor.networkId,pagination:'cursor',limit:'100',...filters,...(cursor?{cursor}:{})});
  const page=await readPage(tx,actor,module,params);
  requireThat(Array.isArray(page.records)&&typeof page.hasMore==='boolean'&&(page.hasMore?typeof page.nextCursor==='string'&&page.nextCursor.length>0:page.nextCursor===null),'INVALID_READ_PAGE','Не удалось прочитать данные визита',502);
  for(const row of page.records){requireThat(!seen.has(row.recordID),'READ_SCOPE_MISMATCH','Данные изменились при загрузке',409);seen.add(row.recordID);rows.push(row);}
  requireThat(rows.length<=5000,'FINANCE_HISTORY_TOO_LARGE','Финансовую историю клиента нужно уточнить',409);
  cursor=page.nextCursor;
  if(cursor){requireThat(!cursors.has(cursor),'INVALID_READ_PAGE','Не удалось полностью прочитать данные',502);cursors.add(cursor);}
 }while(cursor);
 return rows;
}
const canRead=(actor,module)=>{try{readPolicy(actor,module);return true;}catch(error){if(error.status===403)return false;throw error;}};

// Policy selection stays in the domain. Operators receive a scoped amount,
// never the contents of the protected sales-policy module.
export async function readVisitPaymentContext(tx,actor,visitId,{read=readRecord,readPage=readRecords,policy=selectPolicy}={}){
 requireThat(typeof visitId==='string'&&/^[1-9]\d{0,18}$/.test(visitId)&&BigInt(visitId)<=9223372036854775807n,'INVALID_ID','Укажите корректный визит',422);
 const actions=actor.allowedActions??[],canPay=actions.some(code=>['WF-08','WF-09'].includes(code)),canUseProduct=['WF-05','WF-06'].every(code=>actions.includes(code)),canComplete=actions.includes('WF-06');
 requireThat(canPay||canUseProduct||canComplete,'ROLE_FORBIDDEN','Нет доступа к оплате визита',403);
 const visit=await read(tx,actor,'visits',visitId);requireRecord(actor,visit);
 requireThat(visit.client_id&&visit.branch_id,'VISIT_DETAILS_REQUIRED','Заполните клиента и филиал записи',409);
 const client=await read(tx,actor,'clients',visit.client_id);requireRecord(actor,client);
 let eligibleCreditMinor=null,procedureCoverage=null,serviceCompletion=null;
 if(canPay){
  const selected=await policy(tx,'sales_policies',{branchId:visit.branch_id});
  eligibleCreditMinor=await readClientCreditAmount(tx,visit.client_id,visit.branch_id,selected.repayment_branch_mode);
 }
 if((canUseProduct||canComplete)&&['visit_items','client_products','client_product_units','service_deliveries','product_movements'].every(module=>canRead(actor,module))){
  try{
  const visitItems=await scopedRows(tx,actor,'visit_items',{'filter.visit_id':visitId},readPage);
  const deliveries=await scopedRows(tx,actor,'service_deliveries',{'filter.visit_id':visitId},readPage);
  const productUnits=[],movements=[],products=new Map();
  for(const id of new Set(visitItems.map(row=>row.client_product_unit_id).filter(Boolean))){
   const unit=await read(tx,actor,'client_product_units',id);
   const product=products.get(unit.client_product_id)??await read(tx,actor,'client_products',unit.client_product_id);
   requireRecord(actor,product);
   requireThat(product.client_id===visit.client_id,'PRODUCT_CLIENT_MISMATCH','Продукт относится к другому клиенту',403);
   products.set(product.recordID,product);productUnits.push(unit);
   movements.push(...await scopedRows(tx,actor,'product_movements',{'filter.unit_id':id},readPage));
  }
  const allowed=new Set(),available=new Set();
  for(const item of visitItems){
   const unit=productUnits.find(row=>row.recordID===item.client_product_unit_id),product=unit&&products.get(unit.client_product_id);
   if(!unit||!product||unit.network_id!==visit.network_id||product.network_id!==visit.network_id||product.client_id!==visit.client_id||product.allowed_branch_ids?.length&&!product.allowed_branch_ids.includes(visit.branch_id))continue;
   try{const opening=await verifySourceOpeningProduct(tx,product,unit);if(opening?opening.source.rules_json?.rulesVerified===true&&sourceOpeningServiceAllowed(product,opening.pool,visit.branch_id,item.service_id):unit.unit_kind==='money'||unit.service_id===item.service_id){allowed.add(item.recordID);if(product.state==='active')available.add(item.recordID);}}catch(error){if(!error.status||error.status>=500)throw error;}
  }
  const serviceAllowed=(unit,item)=>allowed.has(item.recordID);
  procedureCoverage=deriveVisitProcedureCoverage({visit,visitItems,productUnits,deliveries,movements,serviceAllowed});
  if(canComplete&&['lifecycle_states','sales','sale_items'].every(module=>canRead(actor,module))){
   try{
    const state=await read(tx,actor,'lifecycle_states',visit.state_id),sales=new Map();
    for(const id of new Set(visitItems.map(item=>item.sale_item_id).filter(Boolean))){const item=await read(tx,actor,'sale_items',id),sale=await read(tx,actor,'sales',item.sale_id);sales.set(id,{item,sale});}
    serviceCompletion=deriveServiceCompletion({visit,state,items:visitItems,deliveries,units:new Map(productUnits.map(unit=>[unit.recordID,unit])),sales,coverage:procedureCoverage,serviceAllowed,productAvailable:(unit,item)=>available.has(item.recordID)});
   }catch(error){if(![403,404].includes(error.status))throw error;}
  }
  if(!canUseProduct)procedureCoverage=null;
  }catch(error){if(![403,404].includes(error.status))throw error;procedureCoverage=null;serviceCompletion=null;}
 }
 const quick=canPay?await visitQuickPaymentContext(tx,actor,visit,{readPage,canRead}):{totalMinor:'0',outstandingMinor:'0',hasSale:false,eligibleSellers:[],quickAccounts:{cash:null,card:null},category:null,payments:[]};
 const loyalty=canPay?await readVisitBonuses(tx,actor,visit,quick):{};
 return{...quick,...loyalty,actorId:actor.id,networkId:actor.networkId,visitId:visit.recordID,visitRevision:visit.revision,clientId:visit.client_id,branchId:visit.branch_id,eligibleCreditMinor,procedureCoverage,serviceCompletion};
}
