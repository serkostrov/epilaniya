import {requireThat} from '../errors.mjs';
import {eligibleExistingVisitCredit} from '../visits/visit-payment-context.mjs';

// Expose only an authorized aggregate. A refund in another branch must still
// reduce credit even when its raw movement is not visible to the operator.
export async function readClientCreditAmount(tx,clientId,branchId,branchMode){
 const movements=await tx.list('money_movements',{where:{client_id:clientId,state:'posted'},limit:5001});
 requireThat(movements.length<=5000,'FINANCE_HISTORY_TOO_LARGE','Финансовую историю клиента нужно уточнить',409);
 const allocations=[];
 for(const row of movements.filter(row=>row.kind==='receipt'&&row.affects_client_balance!==false)){
  allocations.push(...await tx.list('payment_allocations',{where:{money_movement_id:row.recordID},limit:5001}));
  requireThat(allocations.length<=5000,'FINANCE_HISTORY_TOO_LARGE','Историю зачётов клиента нужно уточнить',409);
 }
 return eligibleExistingVisitCredit(movements,allocations,branchId,branchMode).toString();
}
