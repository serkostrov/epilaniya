import {identifier} from '../store.mjs';

function moneyClientSQL(tx,alias='r'){
 const scope=(handle,a)=>{const m=tx.module(handle);return `${a}.rel_module=${BigInt(m.moduleID)} AND ${a}.rel_namespace=${BigInt(tx.registry.namespaceID)} AND ${a}.deleted_at IS NULL AND ${a}."values"->'network_id'->>0=$1`;};
 const v=(a,f)=>`${a}."values"->'${f}'->>0`;
 const parent=(handle,ref,a)=>`(SELECT ${v(a,'client_id')} FROM ${identifier(tx.module(handle).table)} ${a} WHERE ${scope(handle,a)} AND ${a}.id=(CASE WHEN (${ref}) ~ '^[0-9]+$' THEN (${ref})::numeric END))`;
 const allocationClient=`(SELECT COALESCE(${v('due','client_id')},${parent('sales',`(SELECT ${v('item','sale_id')} FROM ${identifier(tx.module('sale_items').table)} item WHERE ${scope('sale_items','item')} AND item.id=(CASE WHEN ${v('due','sale_item_id')} ~ '^[0-9]+$' THEN (${v('due','sale_item_id')})::numeric END))`,'due_sale')}) FROM ${identifier(tx.module('payment_allocations').table)} allocation JOIN ${identifier(tx.module('receivables').table)} due ON ${scope('receivables','due')} AND due.id=(CASE WHEN ${v('allocation','receivable_id')} ~ '^[0-9]+$' THEN (${v('allocation','receivable_id')})::numeric END) WHERE ${scope('payment_allocations','allocation')} AND ${v('allocation','money_movement_id')}=${alias}.id::text ORDER BY allocation.id LIMIT 1)`;
 const refundClient=`(SELECT COALESCE(${v('refund','client_id')},${parent('sales',v('refund','sale_id'),'refund_sale')}) FROM ${identifier(tx.module('refunds').table)} refund WHERE ${scope('refunds','refund')} AND ${v('refund','money_movement_id')}=${alias}.id::text ORDER BY refund.id LIMIT 1)`;
 return `COALESCE(${v(alias,'client_id')},${parent('sales',v(alias,'sale_id'),'money_sale')},${parent('visits',v(alias,'visit_id'),'money_visit')},${allocationClient},${refundClient})`;
}

/** Candidate clients are selected in PostgreSQL, then their complete dependency
 * history is read in bounded batches. Period filtering must not remove original
 * allocations/rounding/reversals from a selected client's history. */
export async function* reportClientBatches(tx,p,{debt=false,accountingRunId=null,employeeId=null,batchSize=50,readOnly=false,sharedCandidates=null}={}){
 const predicates=(handle,alias)=>{const module=tx.module(handle);return `${alias}.rel_module=${BigInt(module.moduleID)} AND ${alias}.rel_namespace=${BigInt(tx.registry.namespaceID)} AND ${alias}.deleted_at IS NULL AND ${alias}."values"->'network_id'->>0=$1`;};
 const value=(alias,field)=>`${alias}."values"->'${field}'->>0`;
 const related=(handle,id,field,alias)=>`(SELECT ${value(alias,field)} FROM ${identifier(tx.module(handle).table)} ${alias} WHERE ${predicates(handle,alias)} AND ${alias}.id=(CASE WHEN (${id}) ~ '^[0-9]+$' THEN (${id})::numeric END))`;
 const moduleSQL=(handle,client,time,extra='')=>`SELECT ${client} AS client_id FROM ${identifier(tx.module(handle).table)} r WHERE ${predicates(handle,'r')} AND ${time} AND ${extra||'TRUE'}`;
 const inPeriod=field=>`(${value('r',field)})::timestamptz >=$2::timestamptz AND (${value('r',field)})::timestamptz <$3::timestamptz`;
 const parts=[
  moduleSQL('sales',value('r','client_id'),debt?`(${value('r','sold_at')})::timestamptz <$3::timestamptz`:inPeriod('sold_at')),
  moduleSQL('refunds',value('r','client_id'),`COALESCE((${value('r','approved_at')})::timestamptz,(${value('r','requested_at')})::timestamptz)>=$2::timestamptz AND COALESCE((${value('r','approved_at')})::timestamptz,(${value('r','requested_at')})::timestamptz)<$3::timestamptz`),
  moduleSQL('service_deliveries',value('r','client_id'),inPeriod('occurred_at')),
  moduleSQL('money_movements',moneyClientSQL(tx),inPeriod('occurred_at')),
  moduleSQL('payment_allocations',related('receivables',value('r','receivable_id'),'client_id','due'),inPeriod('allocated_at')),
  moduleSQL('product_movements',related('client_products',related('client_product_units',value('r','unit_id'),'client_product_id','unit'),'client_id','product'),inPeriod('occurred_at')),
  moduleSQL('certificate_allocations',value('r','client_id'),inPeriod('allocated_at')),
  moduleSQL('certificate_allocations',value('r','client_id'),`EXISTS(SELECT 1 FROM ${identifier(tx.module('certificate_allocations').table)} ca WHERE ${predicates('certificate_allocations','ca')} AND ${value('ca','unit_id')}=${value('r','unit_id')} AND (${value('ca','allocated_at')})::timestamptz >=$2::timestamptz AND (${value('ca','allocated_at')})::timestamptz <$3::timestamptz)`),
 ];
 const args=[tx.networkId,p.start,p.end];
 if(accountingRunId){args.push(accountingRunId);parts.push(moduleSQL('accounting_entries',value('r','client_id'),'TRUE',`${value('r','calculation_run_id')}=$4`));}
 if(sharedCandidates && employeeId && !readOnly){
  // Preserve text identity until the existing employee filter has run: e.g.
  // '05' and '5' must not be collapsed by an early bigint conversion.
  const key=JSON.stringify({args,debt});
  if(sharedCandidates.key!==key || !sharedCandidates.table){
   tx.reportCandidateSequence=(tx.reportCandidateSequence??0)+1;
   const table=identifier('epilaniya_report_base_'+tx.reportCandidateSequence);
   await tx.query(`CREATE TEMPORARY TABLE ${table}(client_id text PRIMARY KEY) ON COMMIT DROP`);
   await tx.query(`INSERT INTO ${table} SELECT DISTINCT client_id FROM (${parts.join(' UNION ALL ')}) candidates WHERE client_id IS NOT NULL`,args);
   sharedCandidates.key=key;sharedCandidates.table=table;
  }
  parts.splice(0,parts.length,`SELECT client_id FROM ${sharedCandidates.table}`);
 }
 let employeeFilter='';
 if(employeeId){
  args.push(String(employeeId));const employee='$'+args.length;
  parts.push(moduleSQL('visits',value('r','client_id'),inPeriod('starts_at'),`${value('r','employee_id')}=${employee}`));
  const relatedClients=[['sales','seller_id'],['service_deliveries','employee_id'],['visits','employee_id']].map(([handle,field])=>moduleSQL(handle,value('r','client_id'),'TRUE',`${value('r',field)}=${employee}`));
  relatedClients.push(moduleSQL('certificate_allocations',value('r','client_id'),'TRUE',`${related('client_products',related('client_product_units',value('r','unit_id'),'client_product_id','cert_unit'),'configuration_snapshot_json','cert_product')}::jsonb->'certificate'->'basis'->>'originalSellerId'=${employee}`));
  // Unknown source employees must remain visible as unresolved coverage.
  relatedClients.push(moduleSQL('client_products',value('r','client_id'),'TRUE',`(${value('r','configuration_snapshot_json')})::jsonb ?| ARRAY['externalPackageBalanceV1','externalPackageBalanceV2']`));
  employeeFilter=` AND client_id IN (${relatedClients.join(' UNION ')})`;
 }
 if(readOnly){
  let cursor='0';
  while(true){
   const pageArgs=[...args,cursor,batchSize];
   const rows=(await tx.query(`SELECT client_id::text FROM (SELECT DISTINCT client_id::bigint AS client_id FROM (${parts.join(' UNION ALL ')}) candidates WHERE client_id IS NOT NULL${employeeFilter}) selected WHERE client_id>$${args.length+1}::bigint ORDER BY client_id LIMIT $${args.length+2}`,pageArgs)).rows;
   if(!rows.length)break;yield rows.map(row=>row.client_id);cursor=rows.at(-1).client_id;if(rows.length<batchSize)break;
  }
  return;
 }
 tx.reportCandidateSequence=(tx.reportCandidateSequence??0)+1;
 const table=identifier('epilaniya_report_clients_'+tx.reportCandidateSequence);
 await tx.query(`CREATE TEMPORARY TABLE ${table}(client_id bigint PRIMARY KEY) ON COMMIT DROP`);
 await tx.query(`INSERT INTO ${table} SELECT DISTINCT client_id::bigint FROM (${parts.join(' UNION ALL ')}) candidates WHERE client_id IS NOT NULL${employeeFilter}`,args);
 let cursor='0';
 while(true){const rows=(await tx.query(`SELECT c.client_id::text FROM ${table} c WHERE c.client_id>$1::bigint ORDER BY c.client_id LIMIT $2`,[cursor,batchSize])).rows;
  if(!rows.length)break;yield rows.map(row=>row.client_id);cursor=rows.at(-1).client_id;if(rows.length<batchSize)break;
 }
}

export async function* reportExpenseBatches(tx,p,{batchSize=50}={}){
 const expenses=tx.module('expenses'),money=tx.module('money_movements');
 const base=(alias,m)=>`${alias}.rel_module=${BigInt(m.moduleID)} AND ${alias}.rel_namespace=${BigInt(tx.registry.namespaceID)} AND ${alias}.deleted_at IS NULL AND ${alias}."values"->'network_id'->>0=$1`;
 const {decode}=await import('../store.mjs');
 let cursor='0';
 while(true){const rows=(await tx.query(`SELECT r.* FROM ${identifier(expenses.table)} r WHERE ${base('r',expenses)} AND r.id>$4::bigint AND ((r."values"->'incurred_at'->>0)::timestamptz >=$2::timestamptz AND (r."values"->'incurred_at'->>0)::timestamptz <$3::timestamptz OR EXISTS(SELECT 1 FROM ${identifier(money.table)} m WHERE ${base('m',money)} AND m."values"->'expense_id'->>0=r.id::text AND (m."values"->'occurred_at'->>0)::timestamptz >=$2::timestamptz AND (m."values"->'occurred_at'->>0)::timestamptz <$3::timestamptz)) ORDER BY r.id LIMIT $5`,[tx.networkId,p.start,p.end,cursor,batchSize])).rows;
  if(!rows.length)break;
  const ids=rows.map(row=>String(row.id));
  const movements=(await tx.query(`SELECT m.* FROM ${identifier(money.table)} m WHERE ${base('m',money)} AND m."values"->'expense_id'->>0=ANY($2::text[]) ORDER BY m.id`,[tx.networkId,ids])).rows;
  yield{expenses:rows.map(row=>decode('expenses',row)),money_movements:movements.map(row=>decode('money_movements',row))};
  cursor=String(rows.at(-1).id);if(rows.length<batchSize)break;
 }
}


export async function* unassignedReportMoney(tx,p){
 const m=tx.module('money_movements'),{decode}=await import('../store.mjs');let cursor='0';
 while(true){const rows=(await tx.query(`SELECT r.* FROM ${identifier(m.table)} r WHERE r.rel_module=${BigInt(m.moduleID)} AND r.rel_namespace=${BigInt(tx.registry.namespaceID)} AND r.deleted_at IS NULL AND r."values"->'network_id'->>0=$1 AND r.id>$4::bigint AND (r."values"->'occurred_at'->>0)::timestamptz >=$2::timestamptz AND (r."values"->'occurred_at'->>0)::timestamptz <$3::timestamptz AND r."values"->'state'->>0='posted' AND r."values"->'kind'->>0 IN ('receipt','refund') AND ${moneyClientSQL(tx)} IS NULL ORDER BY r.id LIMIT 50`,[tx.networkId,p.start,p.end,cursor])).rows;
  if(rows.length)yield rows.map(row=>decode('money_movements',row));if(rows.length<50)break;cursor=String(rows.at(-1).id);
 }
}
