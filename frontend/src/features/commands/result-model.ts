import type { Draft } from "./schema-model";
import { money } from "@/lib/format";
import { choiceLabel, isMoney } from "./catalog";

const monetaryIssues = new Set([
  "RECEIVABLE_ALLOCATION_MISMATCH",
  "RECEIVABLE_BALANCE_MISMATCH",
  "SALE_ITEMS_TOTAL_MISMATCH",
  "ATTRIBUTION_SOURCE_TOTAL_MISMATCH",
  "PAYMENT_OVERALLOCATED",
]);
const comparisonValues = new Set([
  "expected",
  "actual",
  "before",
  "after",
  "delta",
  "value",
  "amount",
  "allocated",
]);
/** Only declared monetary units and known reconciliation facts imply kopecks. */
export function resultMoneyContext(value: Draft, inherited = false): boolean {
  if (value.unit_kind === "quantity") return false;
  return (
    inherited ||
    value.unit_kind === "money" ||
    value.format === "money" ||
    monetaryIssues.has(String(value.code))
  );
}
export function formatResultValue(
  key: string,
  value: unknown,
  monetary = false,
): string {
  if (value === null || value === undefined) return "Нет данных";
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  return isMoney(key) || (monetary && comparisonValues.has(key))
    ? money(value)
    : choiceLabel(value);
}

export function continuationRequest(
  code: string,
  request: Draft,
  result: Draft,
): Draft | null {
  if (code === "WF-25" && request.mode === "preview") {
    const run = result.run as Draft | undefined;
    return run?.recordID && run.source_watermark
      ? {
          networkId: request.networkId,
          mode: "activate",
          previewRunId: String(run.recordID),
          expectedWatermark: String(run.source_watermark),
        }
      : null;
  }
  if (code === "WF-26" && request.mode === "preview" && result.previewHash)
    return {
      ...request,
      mode: "merge",
      caseId: result.caseId,
      canonicalClientId: result.canonicalClientId,
      previewHash: result.previewHash,
      confirm: undefined,
      reason: undefined,
    };
  if (
    code === "WF-27" &&
    request.mode === "preview" &&
    result.previewHash &&
    Array.isArray(result.issues) &&
    result.issues.length === 0
  )
    return {
      ...request,
      mode: "apply",
      previewHash: result.previewHash,
      confirm: undefined,
      backupReference: undefined,
    };
  return null;
}
export const keepsResult = (code: string) =>
  [
    "WF-12",
    "WF-13",
    "WF-15",
    "WF-16",
    "WF-17",
    "WF-19",
    "WF-20",
    "WF-21",
    "WF-22",
    "WF-23",
    "WF-24",
    "WF-25",
    "WF-26",
    "WF-27",
    "WF-28",
    "WF-31",
    "WF-32",
    "WF-33",
  ].includes(code);

export const resultLabels: Record<string, string> = {
  run: "Расчёт",
  recordID: "Номер записи",
  state: "Состояние",
  difference: "Изменение показателей",
  breakdown: "Разбивка",
  before: "До изменения",
  after: "После изменения",
  delta: "Разница",
  dimension: "Разрез",
  rows: "Значения",
  old_policy: "Предыдущая версия правил",
  new_policy: "Новая версия правил",
  affected: "Затронутые записи",
  paidBeforeMinor: "Оплачено до объединения",
  candidates: "Найденные группы дублей",
  previewHash: "Код проверенного результата",
  caseId: "Группа дублей",
  canonicalClientId: "Основной клиент",
  previewRunId: "Предварительный расчёт",
  issues: "Обнаруженные проблемы",
  inserted: "Добавлено записей",
  skipped: "Пропущено записей",
  supportedModules: "Поддерживаемые виды данных",
  report: "Результат сверки",
  ok: "Проверки пройдены",
  cash_balances: "Остатки касс",
  checked_at: "Проверено",
  tasks: "Созданные задачи",
  entries: "Проведённые факты",
  totals: "Итоги",
  reports: "Метрики",
  amount_minor: "Сумма, ₽",
  total_minor: "Итого, ₽",
  value: "Значение",
  reason: "Пояснение",
  metric: "Метрика",
  name: "Название",
  code: "Код",
  client_id: "Клиент",
  client_ids: "Клиенты",
  clientsChecked: "Проверено клиентов",
  categoriesAdded: "Добавлено категорий",
  categoriesRevoked: "Снято категорий",
  tasksCreated: "Создано задач",
  processed: "Обработано",
  source_watermark: "Отметка исходных данных",
  calculation_run_id: "Расчёт",
  total: "Итого",
  count: "Количество",
  entryCount: "Всего строк",
  entriesTruncated: "Показана часть строк",
  issueCount: "Расхождения",
  taskCount: "Создано задач",
  credit_minor: "Аванс",
  outstanding_minor: "Долг",
  paid_minor: "Оплачено",
  sold_minor: "Продано",
  module: "Вид данных",
  field: "Поле",
  message: "Описание",
  row: "Строка",
  error: "Ошибка",
  status: "Состояние",
  operationId: "Номер операции",
  requiresFreshLogin: "Требуется повторный вход",
  scopeSynchronization: "Обновление доступа",
};
Object.assign(resultLabels, {
  revenue_minor: "Выручка",
  expense_minor: "Расходы",
  employee_id: "Сотрудник",
  branch_id: "Филиал",
  channel_id: "Источник",
  cash_account_id: "Касса",
  policy_id: "Версия правил",
  metric_id: "Метрика",
  metric_code: "Показатель",
  basis: "Основание",
  source_entity: "Документ-основание",
  entity: "Вид записи",
  id: "Номер записи",
  expected: "Ожидаемое значение",
  actual: "Фактическое значение",
  difference_minor: "Расхождение",
  balance_minor: "Остаток",
  opening_minor: "Начальный остаток",
  incoming_minor: "Поступления",
  outgoing_minor: "Расходы",
  period: "Период",
  lines: "Начисления",
  attendance: "Табель",
  numerator: "Числитель",
  denominator: "Знаменатель",
  format: "Формат показателя",
  dimension: "Разрез",
  warnings: "Замечания",
  channelId: "Источник",
  employeeId: "Сотрудник",
  branchId: "Филиал",
});
