import {requireThat} from '../errors.mjs';
import {integer} from '../math.mjs';

function sameValue(key,left,right){
 if(left==null||right==null)return(left??null)===(right??null);
 if(key==='opening_balance_minor'){
  try{return integer(left)===integer(right);}catch{return false;}
 }
 if(key==='opening_balance_at')return Number.isFinite(Date.parse(left))&&Date.parse(left)===Date.parse(right);
 return left===right;
}

/** Monetary history keeps its original account, currency and opening balance. */
export async function guardCashAccountPatch(tx,current,patch){
 const fixed=['branch_id','currency','opening_balance_minor','opening_balance_at'];
 if(!fixed.some(key=>Object.hasOwn(patch,key)&&!sameValue(key,patch[key],current[key])))return;
 const [outgoing,incoming]=await Promise.all([
  tx.list('money_movements',{where:{cash_account_id:current.recordID,state:'posted'},limit:1}),
  tx.list('money_movements',{where:{destination_account_id:current.recordID,state:'posted'},limit:1}),
 ]);
 requireThat(!outgoing.length&&!incoming.length,'CASH_ACCOUNT_HAS_MOVEMENTS',
  'У кассы есть операции. Филиал, валюту и начальный остаток менять нельзя.',409);
}
