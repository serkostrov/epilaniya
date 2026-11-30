import {allBranches} from './access-policy.mjs';
import {requireBranch,requireRecord} from './auth.mjs';
import {requireThat} from '../errors.mjs';

/** A branch operator cannot change a shared profile or another branch's assignments. */
export function authorizeStaffChange(actor,request,employee,assignments){
 if(employee)requireRecord(actor,employee);
 for(const assignment of request.branches??[])requireBranch(actor,assignment.branchId);
 requireThat(!Object.hasOwn(request.employee??{},'user_id'),'USER_BINDING_FORBIDDEN','Учётная запись меняется отдельно',403);
 if(allBranches(actor))return;
 requireThat(request.userId===undefined,'USER_BINDING_FORBIDDEN','Привязка учётной записи доступна администратору сети',403);
 if(!employee)requireThat(Array.isArray(request.branches)&&request.branches.length>0,'BRANCH_REQUIRED','Назначьте нового сотрудника в доступный филиал');
 if(employee){
  const active=assignments.filter(row=>row.active===true||row.active==='true');
  requireThat(active.some(row=>actor.branches.includes(String(row.branch_id))),'BRANCH_FORBIDDEN','Сотрудник не назначен в доступный филиал',403);
  if(Object.keys(request.employee??{}).length)requireThat(active.every(row=>actor.branches.includes(String(row.branch_id))),'SHARED_EMPLOYEE_PROFILE_FORBIDDEN','Общий профиль сотрудника изменяет администратор сети',403);
 }
}
export function editableStaffAssignments(actor,assignments){
 return allBranches(actor)?assignments:assignments.filter(row=>actor.branches.includes(String(row.branch_id)));
}

export async function staffAssignments(tx,employeeId){
 const rows=await tx.list('employee_branches',{where:{employee_id:employeeId},limit:10001});
 requireThat(rows.length<=10000,'STAFF_ASSIGNMENTS_LIMIT','Слишком много назначений сотрудника',422);
 return rows;
}
export async function authorizeStaffReplay(tx,actor,request){
 if(!request.employeeId){authorizeStaffChange(actor,request,null,[]);return;}
 const employee=await tx.get('employees',String(request.employeeId));
 authorizeStaffChange(actor,request,employee,await staffAssignments(tx,employee.recordID));
}
