import {requireThat} from '../errors.mjs';
import {canAccess} from './access-policy.mjs';

// These capabilities refine a workflow that is already allowed by native ACL.
// Keep this list keyed by operation, rather than by workflow, because one WF
// can intentionally contain several role-specific branches.
export function operationPermission(actor,key){
 return canAccess(actor,'operations',key);
}

export function requireOperationPermission(actor,key){
 requireThat(operationPermission(actor,key),'ROLE_FORBIDDEN','Недостаточно прав для действия',403);
}
