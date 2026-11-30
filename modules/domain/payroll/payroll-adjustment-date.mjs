import {localDateInZone} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

export function payrollAdjustmentDay(occurredAt, timezone) {
  const instant = new Date(occurredAt);
  requireThat(occurredAt && Number.isFinite(instant.getTime()), 'INVALID_PAYROLL_ADJUSTMENT_DATE', 'Некорректная дата корректировки', 409);
  requireThat(timezone, 'BRANCH_TIMEZONE_REQUIRED', 'Укажите часовой пояс филиала', 409);
  try {
    return localDateInZone(timezone, instant);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    requireThat(false, 'BRANCH_TIMEZONE_INVALID', 'Некорректный часовой пояс филиала', 409);
  }
}
