import {requireThat} from '../errors.mjs';
import {integer} from '../math.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const next = day => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0,10);
const date = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number(day.slice(0,4)) > 0 && Number.isFinite(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().slice(0,10) === day;
const money = value => typeof value === 'string' && /^\d+$/.test(value);

/** Observed daily controls remain source amounts, never native accruals. */
export function validatePayrollDailyControls(coverage, from, to) {
  if (!object(coverage) || !Object.hasOwn(coverage,'dailyControls')) return null;
  const daily = coverage.dailyControls;
  requireThat(object(daily) && daily.format === 'payroll-daily-controls.v1' && daily.sourceTenant === coverage.sourceTenant &&
    daily.dateFrom === from && daily.dateTo === to && date(from) && date(to) && from <= to &&
    Object.keys(daily).every(key => ['format','sourceTenant','dateFrom','dateTo','employees'].includes(key)) && Array.isArray(daily.employees),
    'PAYROLL_DAILY_CONTROLS_INVALID','Нужен точный исходный срез зарплаты по дням',409);
  const controls = coverage.employeeControls;
  requireThat(Array.isArray(controls) && controls.length > 0 && daily.employees.length === controls.length &&
    new Set(controls.map(row=>row.employeeId)).size === controls.length && new Set(controls.map(row=>row.sourceEmployeeId)).size === controls.length,
    'PAYROLL_DAILY_CONTROLS_SCOPE','Дневные итоги должны покрывать всех сотрудников исходного среза',409);
  const days=[];
  for(let day=from;day<=to;day=next(day)) {
    requireThat(days.length < 3660,'PAYROLL_DAILY_CONTROLS_LIMIT','Исходный дневной срез превышает допустимый период',409);
    days.push(day);
    if(day===to)break;
  }
  const seen=new Set(), result=new Map();
  for(const employee of daily.employees) {
    requireThat(object(employee) && Object.keys(employee).every(key=>['employeeId','sourceEmployeeId','days'].includes(key)) && !seen.has(employee.employeeId),
      'PAYROLL_DAILY_CONTROLS_SCOPE','Дневной срез содержит повторное или неизвестное сопоставление сотрудника',409);
    seen.add(employee.employeeId);
    const control=controls.find(row=>row.employeeId===employee.employeeId && row.sourceEmployeeId===employee.sourceEmployeeId);
    requireThat(control && money(control.totalMinor) && Array.isArray(employee.days) && employee.days.length===days.length,
      'PAYROLL_DAILY_CONTROLS_INCOMPLETE','Дневной срез должен содержать явную сумму для каждого дня периода',409);
    let total=0n; const values=new Map();
    for(let index=0;index<days.length;index++) {
      const row=employee.days[index];
      requireThat(object(row) && Object.keys(row).every(key=>['workDate','totalMinor'].includes(key)) && row.workDate===days[index] && money(row.totalMinor),
        'PAYROLL_DAILY_CONTROLS_INCOMPLETE','Нарушены даты или денежные суммы дневного среза',409);
      const amount=integer(row.totalMinor); total+=amount; values.set(row.workDate,amount);
    }
    requireThat(integer(control.totalMinor)===integer(total.toString()),'PAYROLL_DAILY_CONTROLS_MISMATCH','Сумма дневных итогов не совпадает с исходным итогом сотрудника',409);
    result.set(employee.employeeId,values);
  }
  return result;
}

export function payrollDailySourceAmount(daily, employeeId, from, to) {
  if (!daily) return null;
  const values=daily.get(employeeId);
  requireThat(date(from) && date(to) && from<=to && values?.has(from) && values.has(to),
    'PAYROLL_DAILY_CONTROLS_RANGE','Дневной срез не покрывает выбранные даты',409);
  let total=0n;
  for(let day=from;day<=to;day=next(day)) {
    requireThat(values.has(day),'PAYROLL_DAILY_CONTROLS_INCOMPLETE','В дневном срезе пропущена дата',409);
    total+=values.get(day);
    if(day===to)break;
  }
  return total.toString();
}
