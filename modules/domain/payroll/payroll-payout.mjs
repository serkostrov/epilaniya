import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {integer,positive} from '../math.mjs';
import {cashBalance} from '../finance/cash-balance.mjs';
import {guardPostingDate} from '../finance/financial-posting-date.mjs';
import {payrollAdjustmentDay} from './payroll-adjustment-date.mjs';

const postedDate=value=>{
 const date=new Date(value);
 requireThat(!Number.isNaN(date.getTime()),'INVALID_DATE','Некорректная дата выплаты');
 requireThat(date.getTime()<=Date.now(),'FUTURE_POSTING_FORBIDDEN','Факт нельзя провести будущей датой');
 return date.toISOString();
};

async function payrollPayable(tx,actor,period,run,employee){
 const lines=(await tx.list('payroll_lines',{where:{payroll_run_id:run.recordID},limit:100000})).filter(line=>line.payroll_run_id===run.recordID);
 requireThat(lines.length>0,'PAYROLL_LINES_MISSING','В расчёте нет строк начислений',409);
 requireThat(lines.reduce((total,line)=>total+integer(line.amount_minor),0n)===integer(run.total_minor),'PAYROLL_LINES_MISMATCH','Строки расчёта не совпадают с итогом запуска',409);
 const employeeLines=lines.filter(line=>line.employee_id===employee.recordID);
 requireThat(employeeLines.length>0,'PAYROLL_EMPLOYEE_NOT_IN_RUN','Для сотрудника нет начислений в выбранном расчёте',404);
 for(const line of employeeLines)requireRecord(actor,line);
 const payable=employeeLines.reduce((total,line)=>total+integer(line.amount_minor),0n);
 requireThat(payable>0n,'PAYROLL_NOT_PAYABLE','Сумма начислений сотрудника должна быть положительной',409);

 const expenses=(await tx.list('expenses',{where:{payroll_run_id:run.recordID,employee_id:employee.recordID},limit:100000})).filter(expense=>expense.payroll_run_id===run.recordID&&expense.employee_id===employee.recordID);
 const movements=(await tx.list('money_movements',{where:{state:'posted'},limit:100000})).filter(movement=>movement.state==='posted');
 let paid=0n;
 for(const expense of expenses){
  requireThat(expense.payroll_period_id===period.recordID,'PAYROLL_PAYOUT_PERIOD_MISMATCH','Выплата связана с другим периодом',409);
  if(expense.state!=='posted')continue;
  const linked=movements.filter(movement=>movement.expense_id===expense.recordID);
  requireThat(linked.length===1&&linked[0].kind==='expense','PAYROLL_PAYOUT_RECONCILIATION_REQUIRED','Проверьте связь расхода с движением денег',409);
  requireThat(integer(linked[0].amount_minor)===integer(expense.amount_minor),'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED','Сумма расхода не совпадает с движением денег',409);
  paid+=integer(linked[0].amount_minor);
 }
 requireThat(paid<=payable,'PAYROLL_PAYOUT_OVERPAID','Выплаты превышают начисления сотрудника',409,{payableMinor:payable.toString(),paidMinor:paid.toString()});
 return{lines,employeeLines,payable,paid,remaining:payable-paid};
}

export async function payoutPayroll(tx,actor,r){
 requireOperationPermission(actor,'payroll_payout');
 requireThat(tx.operationId,'OPERATION_REQUIRED','Выплата проводится в составе бизнес-операции',409);
 const periodId=String(r.periodId??''),runId=String(r.runId??''),employeeId=String(r.employeeId??'');
 requireThat(periodId&&runId&&employeeId,'PAYROLL_PAYOUT_TARGET_REQUIRED','Укажите период, расчёт и сотрудника');
 await tx.lock(`payroll-payout:${tx.networkId}:${periodId}:${runId}:${employeeId}`);

 const period=await tx.get('payroll_periods',periodId,{lock:true});requireRecord(actor,period);
 requireThat(period.state==='closed','PAYROLL_PERIOD_NOT_APPROVED','Сначала утвердите и закройте период зарплаты',409);
 requireThat(period.active_run_id===runId,'PAYROLL_RUN_NOT_CURRENT','Можно выплатить только по активному расчёту периода',409);
 const run=await tx.get('payroll_runs',runId);requireRecord(actor,run);
 requireThat(run.period_id===period.recordID&&run.state==='succeeded','PAYROLL_RUN_NOT_READY','Расчёт зарплаты не завершён',409);
 const employee=await tx.get('employees',employeeId);requireRecord(actor,employee);
 if(!actor.superuser&&!actor.access?.allEmployees&&actor.access?.ownEmployeeOnly)requireThat(employee.recordID===String(actor.employeeId),'EMPLOYEE_FORBIDDEN','Нет доступа к выплате этому сотруднику',403);
 const totals=await payrollPayable(tx,actor,period,run,employee);

 const amount=positive(r.amountMinor);
 requireThat(amount<=totals.remaining,'PAYROLL_PAYOUT_EXCEEDS_REMAINING','Сумма выплаты превышает остаток начислений',409,{payableMinor:totals.payable.toString(),paidMinor:totals.paid.toString(),remainingMinor:totals.remaining.toString()});
 const occurredAt=postedDate(r.occurredAt??new Date().toISOString());
 const account=await tx.get('cash_accounts',String(r.cashAccountId??''),{lock:'share'});
 requireThat(account.active,'ACCOUNT_DISABLED','Касса отключена');requireRecord(actor,account);requireBranch(actor,account.branch_id);
 const accrualBranchId=totals.employeeLines[0].branch_id;
 requireThat(accrualBranchId&&account.branch_id===accrualBranchId&&
  (r.accrualBranchId===undefined||r.accrualBranchId===accrualBranchId)&&
  totals.employeeLines.every(line=>line.branch_id===accrualBranchId),
 'PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED','Филиал должен совпадать с кассой и всеми начислениями сотрудника',409);
 const branch=await tx.get('branches',accrualBranchId);requireRecord(actor,branch);
 const adjustments=await tx.list('payroll_adjustments',{where:{employee_id:employee.recordID,branch_id:accrualBranchId,state:'confirmed'},limit:100000});
 requireThat(adjustments.length<100000,'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED','Не удалось подтвердить состав корректировок',409);
 requireThat(!adjustments.some(adjustment=>{
  const day=payrollAdjustmentDay(adjustment.occurred_at,branch.timezone);
  return day>=period.period_from&&day<=period.period_to;
 }),'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED','Перед выплатой требуется сверка подтверждённых корректировок и исходных выплат',409);
 await guardPostingDate(tx,occurredAt,account.branch_id);
 const network=await tx.get('networks',tx.networkId);
 requireThat(account.currency===network.base_currency,'CURRENCY_MISMATCH','Валюта кассы отличается от валюты сети');
 await tx.lock(`cash:${account.recordID}`);
 const category=await tx.get('finance_categories',String(r.categoryId??''));
 requireThat(category.active&&category.kind==='expense'&&category.is_payroll===true,'INVALID_PAYROLL_CATEGORY','Выберите активную зарплатную статью расходов');
 requireThat(!category.requires_channel,'PAYROLL_CHANNEL_UNSUPPORTED','Для зарплатной статьи не может требоваться рекламный источник');

 const movements=(await tx.list('money_movements',{where:{state:'posted'},limit:100000})).filter(movement=>movement.state==='posted');
 requireThat(await cashBalance(tx,account)>=amount,'INSUFFICIENT_CASH','В кассе недостаточно средств',409);
 requireThat(!movements.some(movement=>movement.operation_id===tx.operationId),'PAYROLL_PAYOUT_DUPLICATE','Эта операция уже содержит движение денег',409);
 const expense=await tx.create('expenses',{branch_id:account.branch_id,category_id:category.recordID,amount_minor:amount.toString(),incurred_at:occurredAt,state:'posted',payroll_period_id:period.recordID,payroll_run_id:run.recordID,employee_id:employee.recordID,note:r.note,operation_id:tx.operationId},{audit:true});
 const movement=await tx.create('money_movements',{kind:'expense',cash_account_id:account.recordID,cash_branch_id:account.branch_id,expense_id:expense.recordID,category_id:category.recordID,amount_minor:amount.toString(),occurred_at:occurredAt,posted_at:new Date().toISOString(),state:'posted',operation_id:tx.operationId},{audit:true});
 return{expense,movement,payableMinor:totals.payable.toString(),previouslyPaidMinor:totals.paid.toString(),paidMinor:(totals.paid+amount).toString(),remainingMinor:(totals.remaining-amount).toString()};
}
