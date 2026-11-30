import {packageRefreshRunIds} from '../finance/package-source-refresh-v2.mjs';
import {requireThat} from '../errors.mjs';
import {collectExternalPackageBalanceMovements} from '../finance/package-external-source-consumption.mjs';

export const SOURCE_OPENING_SHA256='ce51472ca35ab36644425cc2ce4e1317b1c728e7f39c9875c671d87747ca18b6';
const invalid=(ok,reason,product)=>requireThat(ok,'SOURCE_OPENING_INVALID','Начальный остаток не имеет подтверждённого источника',409,{productId:product?.recordID,reason});
const id=value=>typeof value==='string'&&/^[1-9][0-9]*$/.test(value);
const instant=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const hasHash=value=>value===SOURCE_OPENING_SHA256||Array.isArray(value)&&value.some(hasHash)||value&&typeof value==='object'&&Object.values(value).some(hasHash);
export function openingQuantity(value){
 requireThat(typeof value==='string'&&/^\d+(\.\d{1,4})?$/.test(value),'SOURCE_OPENING_INVALID','Некорректное количество начального остатка',409);
 const [whole,fraction='']=value.split('.');return BigInt(whole)*10000n+BigInt(fraction.padEnd(4,'0'));
}
const sameSet=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&[...a].sort().every((v,i)=>v===[...b].sort()[i]);

const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const validBranchMap=(product,pool)=>{
 const map=pool.allowed_service_ids_by_branch;
 return map&&typeof map==='object'&&!Array.isArray(map)&&sameSet(Object.keys(map),product.allowed_branch_ids)&&Object.values(map).every(ids=>Array.isArray(ids)&&ids.length>0&&ids.every(id)&&new Set(ids).size===ids.length&&ids.every(value=>pool.allowed_service_ids.includes(value)))&&sameSet([...new Set(Object.values(map).flat())],pool.allowed_service_ids);
};
/** A source pool always checks the current service in its current branch. */
export function sourceOpeningServiceAllowed(product,pool,branchId,serviceId){
 if(!product.allowed_branch_ids?.includes(branchId)||!pool.allowed_service_ids?.includes(serviceId))return false;
 return pool.allowed_service_ids_by_branch===undefined||validBranchMap(product,pool)&&pool.allowed_service_ids_by_branch[branchId].includes(serviceId);
}

/** A marker alone never exempts ordinary products from financial validation. */
export function sourceOpeningProduct(product,data){
 const config=product.configuration_snapshot_json??{},marked=config.origin==='yclients_opening_v1'||Object.hasOwn(config,'sourceOpening')||product.source_snapshot_id!=null;
 if(!marked)return null;
 const marker=config.sourceOpening;
 invalid(config.origin==='yclients_opening_v1'&&marker&&typeof marker==='object'&&!Array.isArray(marker), 'marker',product);
 invalid(marker.financialBasis==='unresolved'&&id(product.source_snapshot_id)&&id(product.client_id)&&id(product.network_id)&&id(product.branch_id), 'identity',product);
 invalid(product.sale_item_id==null,'financial_sale',product);
 const source=[...(data.source_package_snapshots??[]),...(data.package_dependencies?.source_package_snapshots??[])].find(x=>x.recordID===product.source_snapshot_id);
 invalid(source&&source.network_id===product.network_id&&source.client_id===product.client_id&&source.branch_id===product.branch_id&&source.link_status==='matched','source_owner',product);
 invalid(source.source_system==='yclients'&&source.source_tenant==='624783'&&typeof source.source_instance_id==='string'&&source.source_instance_id.length>0&&source.source_key===`yclients:624783:package:${source.source_instance_id}`&&source.source_key===marker.sourceKey&&typeof marker.sourceKey==='string'&&marker.sourceKey.length>0&&source.source_file_sha256===SOURCE_OPENING_SHA256,'source_provenance',product);
 invalid(instant(marker.asOf)&&instant(marker.asOf)===instant(source.captured_at)&&instant(product.issued_at)===instant(marker.asOf),'source_asof',product);
 invalid(id(source.import_run_id)&&id(source.operation_id)&&source.operation_id===product.operation_id,'operation_trace',product);
 const run=[...(data.import_runs??[]),...(data.package_dependencies?.import_runs??[])].find(x=>x.recordID===source.import_run_id);
 invalid(run&&run.network_id===product.network_id&&run.state==='succeeded'&&run.mode==='apply'&&run.source_system==='yclients'&&hasHash(run.source_checksums_json),'import_run',product);
 const sourceRules=source.rules_json??{},productRules=config.rules??{};
 if(sourceRules.sourceDuration?.kind==='custom_months'||productRules.sourceDuration?.kind==='custom_months')invalid(same(sourceRules.sourceDuration,productRules.sourceDuration),'duration_metadata',product);
 const renderedWildcard=[sourceRules.renderedRule,productRules.renderedRule].some(rule=>rule?.controls?.some(control=>control.locator==='select_service'&&control.value==='Все услуги'));
 if(renderedWildcard)invalid(Array.isArray(sourceRules.categorySelections)&&sourceRules.categorySelections.length>0&&same(sourceRules.categorySelections,productRules.categorySelections)&&same(sourceRules.renderedRule,productRules.renderedRule),'category_proof_metadata',product);
 const pools=source.balance_json;
 invalid(Array.isArray(pools)&&pools.length>0&&new Set(pools.map(p=>p.poolKey)).size===pools.length,'pools',product);
 for(const pool of pools){
  invalid(typeof pool.poolKey==='string'&&pool.poolKey.length>0&&Array.isArray(pool.allowed_service_ids)&&pool.allowed_service_ids.length>0&&pool.allowed_service_ids.every(id)&&new Set(pool.allowed_service_ids).size===pool.allowed_service_ids.length,'pool_services',product);
  const categories=source.rules_json?.categorySelections,productCategories=config.rules?.categorySelections;
  if(categories!==undefined||productCategories!==undefined){
   invalid(Array.isArray(categories)&&categories.length>0&&categories.every(c=>c.selector==='Все услуги')&&same(categories,productCategories),'category_proof_metadata',product);
   invalid(validBranchMap(product,pool),'pool_branch_services',product);
  }else if(pool.allowed_service_ids_by_branch!==undefined)invalid(validBranchMap(product,pool),'pool_branch_services',product);
  openingQuantity(pool.opening_quantity);
 }
 return{source,run,pools};
}

export function sourceOpeningUnit(product,unit,data,{externalMovements}={}){
 const proof=sourceOpeningProduct(product,data);if(!proof)return null;
 invalid(unit.client_product_id===product.recordID&&unit.network_id===product.network_id&&unit.unit_kind==='procedure'&&unit.allocated_revenue_minor==null&&unit.issued_minor==null&&unit.remaining_minor==null,'unit_basis',product);
 const pool=proof.pools.find(x=>x.poolKey===unit.source_pool_key);
 const hasExternal=Object.hasOwn(product.configuration_snapshot_json??{},'externalPackageBalanceV1');
 const external=product.configuration_snapshot_json?.externalPackageBalanceV1;
 const hasV2=Object.hasOwn(product.configuration_snapshot_json??{},'externalPackageBalanceV2');
 const externalFacts=(hasExternal||hasV2)?(externalMovements??collectExternalPackageBalanceMovements(data)):null;
 const externalFact=hasExternal&&externalFacts.get(external.movementId);
 invalid(!hasExternal||externalFact?.product.recordID===product.recordID&&externalFact.unit.recordID===unit.recordID,'external_unit_proof',product);
 invalid(pool&&openingQuantity(unit.issued_quantity)===openingQuantity(hasExternal?external.issuedAfterQuantity:pool.opening_quantity),'unit_pool',product);
 invalid(openingQuantity(unit.remaining_quantity)<=openingQuantity(unit.issued_quantity),'unit_remaining',product);
 invalid(unit.service_id==null||pool.allowed_service_ids.includes(unit.service_id),'unit_service',product);
 if(unit.allowed_service_ids!==undefined)invalid(sameSet(unit.allowed_service_ids,pool.allowed_service_ids),'unit_services',product);
 return{...proof,pool};
}

export async function verifySourceOpeningProduct(tx,product,unit){
 const config=product.configuration_snapshot_json??{};
 if(config.origin!=='yclients_opening_v1'&&!Object.hasOwn(config,'sourceOpening')&&product.source_snapshot_id==null)return null;
 invalid(id(product.source_snapshot_id),'source_reference',product);
 const source=await tx.get('source_package_snapshots',product.source_snapshot_id);
 const run=source.import_run_id?await tx.get('import_runs',source.import_run_id):null;
 const data={source_package_snapshots:[source],import_runs:run?[run]:[]};
 if(Object.hasOwn(config,'externalPackageBalanceV1')||Object.hasOwn(config,'externalPackageBalanceV2')){
  invalid(!Object.hasOwn(config,'externalPackageBalanceV1')||config.externalPackageBalanceV1&&typeof config.externalPackageBalanceV1==='object'&&!Array.isArray(config.externalPackageBalanceV1)&&id(config.externalPackageBalanceV1.importRunId),'external_marker',product);
  data.client_products=[product];data.client_product_units=await tx.list('client_product_units',{where:{client_product_id:product.recordID},limit:10000});data.product_movements=[];
  for(const current of data.client_product_units)data.product_movements.push(...await tx.list('product_movements',{where:{unit_id:current.recordID},limit:100000}));
  for(const runId of packageRefreshRunIds(product)){if(runId!==run?.recordID)data.import_runs.push(await tx.get('import_runs',runId));}
  collectExternalPackageBalanceMovements(data);
 }
 return unit?sourceOpeningUnit(product,unit,data):sourceOpeningProduct(product,data);
}

/** Full operational history is retained; these facts have no proven money value. */
export function sourceOpeningFacts(data){
 const externalMovements=collectExternalPackageBalanceMovements(data);
 const products=new Map(),units=new Map(),moves=new Map((data.product_movements??[]).map(m=>[m.recordID,m])),deliveries=new Map((data.service_deliveries??[]).map(d=>[d.recordID,d]));
 for(const product of data.client_products??[])if(sourceOpeningProduct(product,data))products.set(product.recordID,product);
 for(const unit of data.client_product_units??[]){const product=products.get(unit.client_product_id);if(product){sourceOpeningUnit(product,unit,data,{externalMovements});units.set(unit.recordID,unit);}}
 const facts=[];
 for(const movement of data.product_movements??[]){
  const unit=units.get(movement.unit_id);if(!unit)continue;const product=products.get(unit.client_product_id);
  invalid(movement.network_id===product.network_id&&['issue','consume','restore','expire','cancel'].includes(movement.kind)&&movement.amount_minor==null,'movement_basis',product);
  openingQuantity(movement.quantity);invalid(instant(movement.occurred_at),'movement_date',product);
  const original=movement.reverses_id&&moves.get(movement.reverses_id),delivery=deliveries.get(movement.service_delivery_id??original?.service_delivery_id);
  const external=externalMovements.get(movement.recordID);
  if(['consume','restore'].includes(movement.kind)&&!external){
   const proof=sourceOpeningUnit(product,unit,data,{externalMovements});
   invalid(delivery&&delivery.network_id===product.network_id&&delivery.client_id===product.client_id&&id(delivery.branch_id)&&id(delivery.employee_id)&&instant(delivery.occurred_at)&&sourceOpeningServiceAllowed(product,proof.pool,delivery.branch_id,delivery.service_id)&&delivery.sale_item_id==null,'delivery_basis',product);
  }
  facts.push({product,unit,movement,delivery,external:external?.marker,branchId:external?null:delivery?.branch_id??product.branch_id,at:external?external.marker.occurredAt:movement.kind==='consume'?delivery.occurred_at:movement.occurred_at});
 }
 return{products,units,facts,externalMovements};
}

export function sourceOpeningCoverage(data,period,branches,{employeeId,branchId}={}){
 const {facts}=sourceOpeningFacts(data);
 return facts.filter(f=>(f.external||f.movement.kind!=='issue')&&Date.parse(f.at)>=Date.parse(period.start)&&Date.parse(f.at)<Date.parse(period.end)&&(!branches||(f.external?f.product.allowed_branch_ids.some(id=>branches.includes(id)):branches.includes(f.branchId)))&&(!branchId||(f.external?f.product.allowed_branch_ids.includes(branchId):f.branchId===branchId))&&(!employeeId||f.external||f.delivery?.employee_id===employeeId))
  .map(f=>({code:'SOURCE_PRODUCT_FINANCIAL_BASIS_UNKNOWN',category:'coverage',entity:'product_movements',id:f.movement.recordID,client_id:f.product.client_id,branch_id:f.branchId,product_id:f.product.recordID,unit_id:f.unit.recordID,source_snapshot_id:f.product.source_snapshot_id,source_key:f.product.configuration_snapshot_json.sourceOpening.sourceKey,service_delivery_id:f.delivery?.recordID,employee_id:f.delivery?.employee_id,movement_kind:f.movement.kind,occurred_at:f.at,quantity:f.movement.quantity,financial_basis:'unresolved',...(f.external?{source_balance_reconciliation:true,source_branch_unknown:true,source_employee_unknown:true,source_service_unknown:true,source_captured_at:f.external.occurredAt}:{} )}));
}
