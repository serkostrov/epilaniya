import {integer} from '../math.mjs';
import {identifier} from '../store.mjs';

const value=(field)=>`m."values"->'${field}'->>0`;
const amount=`COALESCE(NULLIF(${value('amount_minor')},''),'0')::numeric`;

// Use the full ledger in PostgreSQL. A paginated record read can silently omit
// old movements and permit a withdrawal against an incorrect balance.
export async function cashBalance(tx,account){
 if(tx.query&&tx.module){
  const m=tx.module('money_movements');
  const sql=`SELECT (COALESCE(SUM(CASE
    WHEN ${value('cash_account_id')}=$4 THEN CASE WHEN ${value('kind')}='receipt' THEN ${amount} ELSE -${amount} END
    WHEN ${value('kind')}='transfer' AND ${value('destination_account_id')}=$4 THEN ${amount}
    ELSE 0::numeric END),0::numeric)+$5::numeric)::text AS balance_minor
   FROM ${identifier(m.table)} m
   WHERE m.rel_module=$1 AND m.rel_namespace=$2 AND m.deleted_at IS NULL
    AND ${value('network_id')}=$3 AND ${value('state')}='posted'
    AND (${value('cash_account_id')}=$4 OR (${value('kind')}='transfer' AND ${value('destination_account_id')}=$4))
    AND (${value('occurred_at')})::timestamptz<=CURRENT_TIMESTAMP
    AND ($6::timestamptz IS NULL OR (${value('occurred_at')})::timestamptz >= $6::timestamptz)`;
  const rows=(await tx.query(sql,[m.moduleID,tx.registry.namespaceID,tx.networkId,account.recordID,String(account.opening_balance_minor??0),account.opening_balance_at??null])).rows;
  return BigInt(rows[0].balance_minor);
 }
 const money=await tx.list('money_movements',{where:{state:'posted'},limit:100000});
 let balance=integer(account.opening_balance_minor??0);
 const openingAt=account.opening_balance_at?Date.parse(account.opening_balance_at):null;
 for(const movement of money){
  const occurredAt=Date.parse(movement.occurred_at);
  if(occurredAt>Date.now()||(openingAt!==null&&occurredAt<openingAt))continue;
  const amount=integer(movement.amount_minor);
  if(movement.cash_account_id===account.recordID)balance+=(movement.kind==='receipt'?1n:-1n)*amount;
  if(movement.kind==='transfer'&&movement.destination_account_id===account.recordID)balance+=amount;
 }
 return balance;
}
