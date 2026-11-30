import {DomainError, requireThat} from '../errors.mjs';
import {integer, nonnegativeQuantity, roundDivide} from '../math.mjs';

export const YCLIENTS_PAYROLL_ROUNDING = 'minor-per-fact-half-up-v1';
const deductionKeys = ['discount', 'cashback', 'certificate', 'package', 'promotionDiscount', 'serviceCost', 'goodsCost', 'costBeforeDiscount', 'serviceVat', 'goodsVat'];
const moneyFields = ['grossMinor', 'retailGrossMinor', 'packageRevaluationMinor', 'discountMinor', 'promotionDiscountMinor', 'combinedDiscountMinor', 'cashbackMinor', 'certificateMinor', 'packageMinor', 'costMinor', 'vatMinor'];
const units = new Map([['В час', 'hour'], ['В день', 'day'], ['В месяц', 'month']]);
const own = (value, key) => Object.hasOwn(value, key);

function id(value, name) {
  requireThat(typeof value === 'string' && value.length > 0 && value.trim() === value, 'INVALID_SOURCE_ID', `Требуется точный ${name}`);
  return value;
}
function amount(value, name) {
  requireThat(value !== undefined && value !== null, 'MISSING_FACT_INPUT', `Не задано поле ${name}`);
  const result = integer(value, name);
  requireThat(result >= 0n, 'UNSUPPORTED_REVERSAL', 'Отрицательный факт требует исходного замороженного начисления и доказательства возврата');
  return result;
}
function decimal(value, name) {
  requireThat(typeof value === 'string', 'INVALID_DECIMAL', `Поле ${name}: требуется строка с точным десятичным числом`);
  return nonnegativeQuantity(value);
}
function capturedNumber(value, scale, name) {
  const scaled = decimal(value, name) * scale;
  requireThat(scaled % 10000n === 0n, 'INVALID_CAPTURE_PRECISION', `Поле ${name}: неподдерживаемая точность`);
  return integer((scaled / 10000n).toString(), name).toString();
}
function capturedReward(value, unit) {
  requireThat(unit === '0' || unit === '1', 'INVALID_CAPTURE_UNIT', 'Неизвестная единица исходного вознаграждения');
  return unit === '0'
    ? {type: 'percentage', rateBps: capturedNumber(value, 100n, 'reward')}
    : {type: 'fixed', amountMinor: capturedNumber(value, 100n, 'reward')};
}
function exceptions(rows) {
  requireThat(Array.isArray(rows), 'INVALID_CAPTURE', 'Не заданы исходные исключения');
  return rows.map(row => {
    requireThat(Array.isArray(row) && row.length === 4, 'INVALID_CAPTURE', 'Неполная строка исходного исключения');
    return {categoryId: id(row[0], 'categoryId'), itemId: id(row[1], 'itemId'), reward: capturedReward(row[2], row[3])};
  });
}
function supportedFields(value, fields) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_RULE_BLOCK', 'Неполный блок исходного правила');
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) requireThat(value[key] === false || value[key] === null || value[key] === 0 || value[key] === '0', 'UNSUPPORTED_RULE_FIELD', 'Неизвестное активное поле исходного правила');
  }
}

/** Compact v1 has no customer names in the executable projection. */
export function normalizeCapturedRule(tuple, sourceExtras) {
  requireThat(Array.isArray(tuple) && tuple.length === 8, 'INVALID_CAPTURE', 'Неверный формат исходного правила');
  const [sourceTenant, sourceRuleId, , salary, defaults, flags, serviceRows, goodsRows] = tuple;
  requireThat(Array.isArray(salary) && salary.length === 7 && Array.isArray(defaults) && defaults.length === 3 && typeof flags === 'string' && /^[01]{11}$/.test(flags), 'INVALID_CAPTURE', 'Неполное исходное правило');
  requireThat(units.has(salary[1]) && units.has(salary[3]), 'INVALID_CAPTURE_UNIT', 'Неизвестный период фиксированной части');
  if (sourceExtras) supportedFields(sourceExtras, ['verified', 'createdRecordMinor']);
  return {
    format: 'yclients_v1', sourceTenant: id(sourceTenant, 'sourceTenant'), sourceRuleId: id(sourceRuleId, 'sourceRuleId'),
    salary: {fixedMinor: capturedNumber(salary[0], 100n, 'fixed'), unit: units.get(salary[1]), minimumMinor: capturedNumber(salary[2], 100n, 'minimum'), minimumUnit: units.get(salary[3])},
    services: {defaultReward: capturedReward(defaults[0], '0'), exceptions: exceptions(serviceRows)},
    goods: {defaultReward: capturedReward(defaults[1], '0'), exceptions: exceptions(goodsRows)},
    deductions: Object.fromEntries(deductionKeys.map((key, index) => [key, flags[index + 1] === '1'])),
    group: {attendedReward: {type: 'fixed', amountMinor: '0'}, emptyReward: {type: 'fixed', amountMinor: '0'}, perAttendedClient: flags[0] === '1'},
    booking: {createdRecordMinor: sourceExtras?.verified === true ? amount(sourceExtras.createdRecordMinor, 'createdRecordMinor').toString() : null, createdServiceReward: {type: 'fixed', amountMinor: '0'}, onlineAttendedServiceReward: {type: 'fixed', amountMinor: '0'}},
    turnover: {rateBps: capturedNumber(salary[4], 100n, 'turnover'), basis: salary[5], kind: salary[6]},
    promotionReward: capturedReward(defaults[2], '0'),
    metadata: {unsupportedInputs: sourceExtras?.verified === true ? [] : ['booking.createdRecordMinor']},
  };
}

function reward(value) {
  requireThat(value && typeof value === 'object' && ['percentage', 'fixed'].includes(value.type), 'INVALID_RULE_REWARD', 'Не задан тип вознаграждения');
  const field = value.type === 'percentage' ? 'rateBps' : 'amountMinor';
  const rate = amount(value[field], field);
  supportedFields(value, ['type', 'rateBps', 'amountMinor']);
  requireThat(value.type !== 'percentage' || rate <= 10000n, 'INVALID_RULE_REWARD', 'Процент должен быть от 0 до 100');
  requireThat(!own(value, value.type === 'percentage' ? 'amountMinor' : 'rateBps'), 'CONFLICTING_REWARD', 'В вознаграждении заданы конкурирующие ставки');
  return {type: value.type, rate};
}
export function validateYclientsPayrollRule(rule) {
  requireThat(rule?.format === 'yclients_v1', 'INVALID_RULE_FORMAT', 'Неизвестный формат правила');
  id(rule.sourceTenant, 'sourceTenant'); id(rule.sourceRuleId, 'sourceRuleId');
  supportedFields(rule, ['format', 'sourceTenant', 'sourceRuleId', 'roundingPolicy', 'roundingVersion', 'salary', 'services', 'goods', 'deductions', 'group', 'booking', 'turnover', 'promotionReward', 'metadata']);
  requireThat(rule.roundingPolicy === 'half_up_per_fact' && rule.roundingVersion === YCLIENTS_PAYROLL_ROUNDING, 'UNSUPPORTED_ROUNDING', 'Требуются явные политика и версия округления');
  requireThat(rule.salary && ['hour', 'day', 'month'].includes(rule.salary.unit) && ['hour', 'day', 'month'].includes(rule.salary.minimumUnit), 'INVALID_SALARY', 'Не задан период фиксированной части');
  supportedFields(rule.salary, ['fixedMinor', 'unit', 'minimumMinor', 'minimumUnit']);
  const fixed = amount(rule.salary.fixedMinor, 'fixedMinor');
  requireThat(amount(rule.salary.minimumMinor, 'minimumMinor') === 0n, 'UNSUPPORTED_MINIMUM', 'Минимум требует подтверждённого порядка расчёта');
  requireThat(fixed === 0n || rule.salary.unit !== 'month', 'UNSUPPORTED_MONTHLY_SALARY', 'Месячная фиксированная часть требует подтверждённого календаря и пропорции');
  for (const kind of ['services', 'goods']) {
    const part = rule[kind]; reward(part?.defaultReward);
    supportedFields(part, ['defaultReward', 'exceptions']);
    requireThat(Array.isArray(part.exceptions), 'INVALID_EXCEPTIONS', 'Не заданы исключения ставок');
    const seen = new Set();
    for (const entry of part.exceptions) {
      id(entry.categoryId, 'categoryId'); id(entry.itemId, 'itemId'); reward(entry.reward);
      supportedFields(entry, ['categoryId', 'itemId', 'reward']);
      const key = JSON.stringify([entry.categoryId, entry.itemId]);
      requireThat(!seen.has(key), 'CONFLICTING_EXCEPTION', 'Конкурирующие исключения для одной категории и позиции'); seen.add(key);
    }
  }
  requireThat(rule.deductions && deductionKeys.every(key => typeof rule.deductions[key] === 'boolean'), 'INVALID_DEDUCTIONS', 'Не заданы все флаги вычетов');
  supportedFields(rule.deductions, deductionKeys);
  requireThat(!(rule.deductions.costBeforeDiscount && (rule.deductions.serviceCost || rule.deductions.goodsCost)), 'UNSUPPORTED_DEDUCTION_ORDER', 'Порядок вычета себестоимости требует подтверждённой семантики');
  requireThat(rule.group && typeof rule.group.perAttendedClient === 'boolean', 'INVALID_GROUP_RULE', 'Не задано правило групп');
  supportedFields(rule.group, ['attendedReward', 'emptyReward', 'perAttendedClient']);
  for (const value of [rule.group.attendedReward, rule.group.emptyReward]) requireThat(reward(value).rate === 0n, 'UNSUPPORTED_GROUP', 'Групповое вознаграждение требует подтверждённой семантики');
  requireThat(rule.booking?.createdRecordMinor !== null && rule.booking?.createdRecordMinor !== undefined && (!rule.metadata?.unsupportedInputs || rule.metadata.unsupportedInputs.length === 0), 'MISSING_RULE_INPUT', 'Не подтверждено исходное вознаграждение за создание записи');
  supportedFields(rule.booking, ['createdRecordMinor', 'createdServiceReward', 'onlineAttendedServiceReward']);
  requireThat(amount(rule.booking.createdRecordMinor, 'createdRecordMinor') === 0n, 'UNSUPPORTED_BOOKING', 'Вознаграждение за создание записи требует подтверждённой семантики');
  for (const value of [rule.booking?.createdServiceReward, rule.booking?.onlineAttendedServiceReward]) requireThat(reward(value).rate === 0n, 'UNSUPPORTED_BOOKING', 'Вознаграждение за запись требует подтверждённой семантики');
  requireThat(amount(rule.turnover?.rateBps, 'turnover.rateBps') === 0n, 'UNSUPPORTED_TURNOVER', 'Оборот требует подтверждённого состава базы и периода');
  supportedFields(rule.turnover, ['rateBps', 'basis', 'kind']);
  requireThat(reward(rule.promotionReward).rate === 0n, 'UNSUPPORTED_PROMOTION_REWARD', 'Вознаграждение за акцию требует подтверждённой семантики');
  return fixed;
}
function validDate(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) >= 1, 'INVALID_PAYROLL_DATE', 'Требуется локальная дата YYYY-MM-DD');
  const parsed = new Date(`${value}T00:00:00.000Z`);
  requireThat(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value, 'INVALID_PAYROLL_DATE', 'Невозможная календарная дата');
}
function selectedReward(part, fact) {
  id(fact.sourceCategoryId, 'sourceCategoryId'); id(fact.sourceItemId, 'sourceItemId');
  requireThat(fact.sourceItemId !== '0', 'INVALID_SOURCE_ID', 'Факт должен ссылаться на конкретную исходную позицию');
  return reward(part.exceptions.find(entry => entry.categoryId === fact.sourceCategoryId && entry.itemId === fact.sourceItemId)?.reward
    ?? part.exceptions.find(entry => entry.categoryId === fact.sourceCategoryId && entry.itemId === '0')?.reward ?? part.defaultReward);
}
function discountInput(rule, fact, servicePriceCommission) {
  const marked = own(fact, 'discountMode');
  requireThat(!marked || fact.discountMode === 'combined_manual_and_promotion', 'INVALID_DISCOUNT_MODE', 'Неизвестный исходный формат скидки');
  requireThat(!own(fact, 'combinedDiscountMinor') || marked, 'INVALID_DISCOUNT_MODE', 'Объединённая скидка требует явного исходного формата');
  if (!marked) return null; // existing independent manual/promotion components
  requireThat(!own(fact, 'discountMinor') && !own(fact, 'promotionDiscountMinor'), 'CONFLICTING_DISCOUNT_FIELDS', 'Объединённая скидка не должна содержать отдельные компоненты');
  const combined = amount(fact.combinedDiscountMinor, 'combinedDiscountMinor');
  requireThat(servicePriceCommission || rule.deductions.discount === rule.deductions.promotionDiscount, 'UNSUPPORTED_DISCOUNT_SPLIT', 'Объединённая скидка не позволяет применить только один из двух вычетов');
  return {amount: servicePriceCommission || rule.deductions.discount ? combined : 0n};
}
function commissionBase(rule, fact, discount, servicePriceCommission) {
  let base = amount(fact.grossMinor, 'grossMinor');
  const bonusService = fact.kind === 'service' && own(fact, 'bonusServiceBaseMinor');
  if (fact.kind === 'service' && ((own(fact, 'packageMinor') && amount(fact.packageMinor, 'packageMinor') > 0n) || own(fact, 'packageRevaluationMinor'))) {
    const retail = amount(fact.retailGrossMinor, 'retailGrossMinor');
    const revaluation = amount(fact.packageRevaluationMinor, 'packageRevaluationMinor');
    requireThat(retail >= revaluation && retail - revaluation === base, 'PACKAGE_VALUATION_MISMATCH', 'Стоимость услуги должна соответствовать исходной стоимости после перерасчёта по абонементу');
  }
  if (bonusService) {
    const settledBase = amount(fact.bonusServiceBaseMinor, 'bonusServiceBaseMinor');
    requireThat(settledBase <= base, 'PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED', 'База после зачёта бонусов превышает стоимость услуги');
    base = settledBase;
  } else if (discount) base -= discount.amount;
  for (const key of ['discount', 'cashback', 'certificate', 'package', 'promotionDiscount']) {
    const priceDiscount = key === 'discount' || key === 'promotionDiscount';
    if ((priceDiscount && (discount || bonusService)) || ((servicePriceCommission || bonusService) && key === 'certificate')) continue;
    if (rule.deductions[key] || (servicePriceCommission && priceDiscount)) base -= amount(fact[`${key}Minor`], `${key}Minor`);
  }
  if (rule.deductions[fact.kind === 'service' ? 'serviceCost' : 'goodsCost']) base -= amount(fact.costMinor, 'costMinor');
  if (rule.deductions[fact.kind === 'service' ? 'serviceVat' : 'goodsVat']) base -= amount(fact.vatMinor, 'vatMinor');
  requireThat(base >= 0n, 'NEGATIVE_COMMISSION_BASE', 'Вычеты превышают валовую стоимость; проверьте непересекающиеся составляющие');
  return base;
}

/** Pure calculator. Source verification/assignment joins and authorization belong to the caller. */
export function calculateYclientsPayroll({rule, facts, employeeId, dateFrom, dateTo, coverage, servicePriceCommission = false} = {}) {
  const issues = [], lines = [];
  const captureIssue = error => issues.push({code: error instanceof DomainError ? error.code : 'INVALID_PAYROLL_INPUT', message: error instanceof DomainError ? error.message : 'Некорректный вход расчёта'});
  let fixed;
  try {
    fixed = validateYclientsPayrollRule(rule); id(employeeId, 'employeeId'); validDate(dateFrom); validDate(dateTo);
    requireThat(dateFrom <= dateTo, 'INVALID_PAYROLL_PERIOD', 'Начало периода позже окончания');
    requireThat(Array.isArray(facts), 'INVALID_PAYROLL_FACTS', 'Не задан проверенный снимок фактов');
    requireThat(coverage?.verified === true && coverage.complete === true, 'INCOMPLETE_SOURCE_COVERAGE', 'Нужен полный проверенный снимок фактов');
    requireThat(coverage.sourceTenant === rule.sourceTenant && coverage.employeeId === employeeId && coverage.dateFrom === dateFrom && coverage.dateTo === dateTo, 'SOURCE_COVERAGE_MISMATCH', 'Покрытие не соответствует филиалу, сотруднику или периоду');
  } catch (error) { captureIssue(error); return {totalMinor: null, lines, issues, complete: false, roundingVersion: YCLIENTS_PAYROLL_ROUNDING}; }
  const seen = new Set();
  for (const fact of facts) {
    try {
      requireThat(fact && typeof fact === 'object', 'INVALID_PAYROLL_FACT', 'Некорректный исходный факт');
      id(fact.sourceKey, 'sourceKey'); id(fact.sourceTenant, 'sourceTenant'); id(fact.employeeId, 'employeeId'); validDate(fact.workDate);
      requireThat(fact.sourceTenant === rule.sourceTenant, 'SOURCE_TENANT_MISMATCH', 'Факт принадлежит другому исходному филиалу');
      requireThat(!seen.has(fact.sourceKey), 'DUPLICATE_SOURCE_KEY', 'Исходный факт повторён в снимке'); seen.add(fact.sourceKey);
      requireThat(['service', 'goods', 'attendance', 'booking', 'branch_metric'].includes(fact.kind), 'INVALID_FACT_KIND', 'Неизвестный тип исходного факта');
      if (fact.employeeId !== employeeId || fact.workDate < dateFrom || fact.workDate > dateTo) continue;
      requireThat(!fact.reversalOf && !fact.isRefund, 'UNSUPPORTED_REVERSAL', 'Возврат требует исходного замороженного начисления и доказательства возврата');
      for (const field of moneyFields) if (own(fact, field)) amount(fact[field], field);
      const useServicePrice = servicePriceCommission && fact.kind === 'service';
      const discount = discountInput(rule, fact, useServicePrice);
      if (own(fact, 'quantity')) decimal(fact.quantity, 'quantity');
      for (const field of ['hours', 'shifts']) if (own(fact, field)) decimal(fact[field], field);
      if (fact.kind === 'booking' || fact.kind === 'branch_metric') continue; // all corresponding rewards have been checked as zero
      let base, result, rate;
      if (fact.kind === 'attendance') {
        if (fixed === 0n) continue;
        const field = rule.salary.unit === 'hour' ? 'hours' : 'shifts';
        requireThat(own(fact, field), 'MISSING_FACT_INPUT', `Не задано поле ${field}`);
        const unitsWorked = decimal(fact[field], field);
        base = fixed; result = roundDivide(fixed * unitsWorked, 10000n);
      } else {
        requireThat(!fact.groupKey && fact.isGroup !== true, 'UNSUPPORTED_GROUP', 'Групповой факт требует подтверждённого расчёта группы');
        rate = selectedReward(rule[fact.kind === 'service' ? 'services' : 'goods'], fact);
        if (rate.rate === 0n) continue;
        if (fact.kind === 'service') {
          requireThat(typeof fact.attended === 'boolean', 'MISSING_FACT_INPUT', 'Не задан признак оказания услуги attended');
          if (!fact.attended) continue;
        }
        if (rate.type === 'percentage') { base = commissionBase(rule, fact, discount, useServicePrice); result = roundDivide(base * rate.rate, 10000n); }
        else {
          requireThat(!deductionKeys.some(key => key !== 'costBeforeDiscount' && rule.deductions[key]), 'UNSUPPORTED_FIXED_DEDUCTIONS', 'Вычеты при фиксированном вознаграждении требуют подтверждённой семантики');
          requireThat(own(fact, 'quantity'), 'MISSING_FACT_INPUT', 'Не задано количество quantity');
          const qty = decimal(fact.quantity, 'quantity');
          requireThat(qty > 0n, 'INVALID_QUANTITY', 'Количество должно быть положительным');
          base = rate.rate; result = roundDivide(base * qty, 10000n);
        }
      }
      lines.push({sourceKey: fact.sourceKey, kind: fact.kind, workDate: fact.workDate, baseMinor: base.toString(), ...(rate?.type === 'percentage' ? {rateBps: rate.rate.toString()} : {}), amountMinor: result.toString(), ruleSourceId: rule.sourceRuleId});
    } catch (error) { captureIssue(error); }
  }
  lines.sort((a, b) => a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0);
  let totalMinor = null;
  if (issues.length === 0) {
    try { totalMinor = integer(lines.reduce((sum, line) => sum + BigInt(line.amountMinor), 0n).toString(), 'totalMinor').toString(); }
    catch (error) { captureIssue(error); }
  }
  return {totalMinor, lines, issues, complete: issues.length === 0, roundingVersion: YCLIENTS_PAYROLL_ROUNDING};
}
