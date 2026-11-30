import {requireThat} from '../errors.mjs';

/** Unresolved source observations are typed metadata, never monetary defaults. */
export function validatePayrollSourceGaps(value) {
  if (value === undefined) return [];
  requireThat(Array.isArray(value) && value.length <= 1000, 'PAYROLL_SOURCE_GAPS_INVALID', 'Пробелы исходных данных должны быть ограниченным списком');
  for (const item of value) {
    requireThat(item && typeof item === 'object' && !Array.isArray(item) &&
      Object.keys(item).every(key => ['code','message','sourceEmployeeId','sourceKey','workDate'].includes(key)) &&
      typeof item.code === 'string' && /^[A-Z][A-Z0-9_]{1,99}$/.test(item.code) &&
      typeof item.message === 'string' && item.message.trim() === item.message && item.message.length > 0 && item.message.length <= 500,
      'PAYROLL_SOURCE_GAPS_INVALID', 'Нужны точные код и причина пробела исходных данных');
    if (item.sourceEmployeeId !== undefined) requireThat(typeof item.sourceEmployeeId === 'string' && /^[1-9][0-9]{0,18}$/.test(item.sourceEmployeeId) && BigInt(item.sourceEmployeeId) <= 9223372036854775807n,
      'PAYROLL_SOURCE_GAPS_INVALID', 'Неверный исходный сотрудник в пробеле данных');
    if (item.sourceKey !== undefined) requireThat(typeof item.sourceKey === 'string' && item.sourceKey.trim() === item.sourceKey && item.sourceKey.length > 0 && item.sourceKey.length <= 500,
      'PAYROLL_SOURCE_GAPS_INVALID', 'Неверный ключ исходного наблюдения');
    if (item.workDate !== undefined) requireThat(typeof item.workDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.workDate) && Number(item.workDate.slice(0,4)) > 0 && Number.isFinite(Date.parse(item.workDate)) && new Date(item.workDate).toISOString().slice(0,10) === item.workDate,
      'PAYROLL_SOURCE_GAPS_INVALID', 'Неверная дата исходного пробела');
  }
  return structuredClone(value);
}

export function payrollSourceGapIssues(gaps, selectedSourceEmployees) {
  return gaps.filter(item => !item.sourceEmployeeId || !selectedSourceEmployees || selectedSourceEmployees.has(item.sourceEmployeeId))
    .map(({code,message}) => ({code,message}));
}
