import {requireFinanceOverview} from './finance-visibility.mjs';
import {buildReadSource} from '../read-query.mjs';
import {requireBranch} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {identifier} from '../store.mjs';

const value=(alias,field)=>`${alias}."values"->'${field}'->>0`;
const amount=(alias,field)=>`COALESCE(NULLIF(${value(alias,field)},''),'0')::numeric`;

function addTotals(rows){
 const branches=new Map();let total=0n;
 const accounts=rows.map(row=>{
  requireThat(/^\d+$/.test(String(row.account_id))&&/^\d+$/.test(String(row.branch_id)),'CASH_ACCOUNT_SCOPE_INVALID','Касса без подтверждённого филиала',409);
  const balance=BigInt(row.balance_minor);
  total+=balance;
  branches.set(row.branch_id,(branches.get(row.branch_id)??0n)+balance);
  return {accountId:String(row.account_id),branchId:String(row.branch_id),name:String(row.name),kind:String(row.kind),currency:String(row.currency),balance_minor:balance.toString()};
 });
 return {total_minor:total.toString(),branches:[...branches].map(([branchId,balance])=>({branchId,balance_minor:balance.toString()})),accounts};
}

export async function readCashSummary(tx,actor,{branchId=null}={}){
 requireFinanceOverview(actor);
 if(branchId!==null){
  requireThat(/^\d+$/.test(String(branchId)),'INVALID_BRANCH','Неверный филиал',422);
  requireBranch(actor,String(branchId));
  await tx.get('branches',String(branchId));
 }
 const query={ids:null,filters:branchId===null?[]:[{field:'branch_id',value:String(branchId)}],ranges:[],q:''};
 // A visible account is the authorization boundary. The movements are only
 // aggregated into that account; no movement or customer fields are returned.
 const source=buildReadSource(tx,actor,'cash_accounts',query);
 const movements=tx.module('money_movements');
 const args=[...source.args,String(movements.moduleID),String(tx.registry.namespaceID),tx.networkId];
 const moduleParam=`$${source.args.length+1}`;
 const namespaceParam=`$${source.args.length+2}`;
 const networkParam=`$${source.args.length+3}`;
 const sql=`WITH visible_accounts AS NOT MATERIALIZED (${source.sql})
SELECT a.id::text AS account_id,
 ${value('a','branch_id')} AS branch_id,
 ${value('a','name')} AS name,
 ${value('a','kind')} AS kind,
 ${value('a','currency')} AS currency,
 (${amount('a','opening_balance_minor')}+COALESCE(movement_delta.delta,0::numeric))::text AS balance_minor
FROM visible_accounts a
LEFT JOIN LATERAL (
 SELECT SUM(CASE
   WHEN ${value('m','cash_account_id')}=a.id::text THEN
     CASE WHEN ${value('m','kind')}='receipt' THEN ${amount('m','amount_minor')} ELSE -${amount('m','amount_minor')} END
   WHEN ${value('m','kind')}='transfer' AND ${value('m','destination_account_id')}=a.id::text THEN ${amount('m','amount_minor')}
   ELSE 0::numeric END) AS delta
 FROM ${identifier(movements.table)} m
 WHERE m.rel_module=${moduleParam} AND m.rel_namespace=${namespaceParam} AND m.deleted_at IS NULL
   AND ${value('m','network_id')}=${networkParam} AND ${value('m','state')}='posted'
   AND (${value('m','occurred_at')})::timestamptz<=CURRENT_TIMESTAMP
   AND (NULLIF(${value('a','opening_balance_at')},'') IS NULL OR (${value('m','occurred_at')})::timestamptz>=(${value('a','opening_balance_at')})::timestamptz)
   AND (${value('m','cash_account_id')}=a.id::text OR (${value('m','kind')}='transfer' AND ${value('m','destination_account_id')}=a.id::text))
) movement_delta ON TRUE
ORDER BY ${value('a','branch_id')}, ${value('a','name')}, a.id`;
 const rows=(await tx.query(sql,args)).rows;
 return {networkId:actor.networkId,branchId:branchId===null?null:String(branchId),...addTotals(rows)};
}
