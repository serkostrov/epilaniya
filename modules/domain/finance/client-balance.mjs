import {requireThat} from '../errors.mjs';

// Historical cash facts may prove payment without proving a spendable advance.
// Absence of the optional flag preserves the existing posting semantics.
export const affectsClientBalance=movement=>movement.affects_client_balance!==false;
export const CLIENT_BALANCE_ALLOCATION_ERROR='ALLOCATION_WITHOUT_CLIENT_BALANCE';
export function requireClientBalanceAllocation(movement){
 requireThat(affectsClientBalance(movement),CLIENT_BALANCE_ALLOCATION_ERROR,
  'Кассовая операция не подтверждает средства для зачёта',409,{moneyMovementId:movement.recordID});
}
