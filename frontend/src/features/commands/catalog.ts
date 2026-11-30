import type { JsonSchema, Schema } from "@/lib/types";

/** WF-29 services and access have dedicated editors; this guard owns staff forms. */
export function canRunGenericCommand(schema: Schema, code: string): boolean {
  return (
    schema.permissions.actions.includes(code) &&
    (code !== "WF-29" ||
      schema.permissions.operations?.includes("manage_employee_profiles") ===
        true)
  );
}

const labels: Record<string, string> = {
  reason: "Причина действия",
  clientId: "Клиент",
  fullName: "Имя клиента",
  lastName: "Фамилия",
  firstName: "Имя",
  middleName: "Отчество",
  birthDate: "Дата рождения",
  note: "Комментарий",
  personalDiscountBps: "Личная скидка, %",
  responsibleEmployeeId: "Ответственный сотрудник",
  contacts: "Контакты",
  sourceId: "Источник обращения",
  occurredAt: "Дата и время",
  sourceSystem: "Система-источник",
  rawSource: "Исходное название источника",
  evidence: "Основание изменения источника",
  branchId: "Филиал",
  origin: "Способ обращения",
  serviceId: "Услуга",
  preferredAt: "Желаемое время",
  nextContactAt: "Следующий контакт",
  externalEventId: "Идентификатор события источника",
  leadId: "Сделка",
  stateId: "Новый этап",
  actionCode: "Код настроенного действия",
  declineReasonId: "Причина отказа",
  employeeId: "Сотрудник",
  resourceId: "Аппарат",
  startsAt: "Начало",
  endsAt: "Окончание",
  items: "Позиции",
  policyId: "Версия правил",
  seriesId: "Серия визитов",
  purpose: "Назначение",
  discountBps: "Скидка, %",
  sumDurations: "Суммировать длительность услуг",
  durationMinutes: "Длительность, минут",
  mode: "Действие",
  utmSource: "UTM источник",
  utmMedium: "UTM тип",
  utmCampaign: "UTM кампания",
  utmContent: "UTM объявление",
  utmTerm: "UTM ключевое слово",
  intervalId: "Рабочий интервал",
  kind: "Тип",
  visitId: "Визит",
  itemResources: "Аппараты по позициям визита",
  startsAtList: "Даты визитов",
  sellerId: "Продавец",
  salesPolicyId: "Правила продаж",
  accountingPolicyId: "Правила учёта",
  number: "Номер продажи",
  soldAt: "Дата продажи",
  installments: "График рассрочки",
  payment: "Оплата вместе с продажей",
  cashAccountId: "Касса или счёт",
  categoryId: "Категория",
  amountMinor: "Сумма, ₽",
  saleId: "Продажа",
  connectionId: "Подключение",
  providerPaymentId: "Номер платежа у провайдера",
  paymentIntentId: "Платёжная ссылка",
  allocations: "Распределение оплаты",
  productId: "Продукт клиента",
  movementId: "Списание продукта",
  entityKind: "Вид записи",
  recordId: "Запись",
  dueAt: "Срок",
  dedupeKey: "Уникальный код задачи",
  ruleId: "Правило автоматизации",
  payload: "Параметры действия",
  actionId: "Отложенное действие",
  limit: "Максимум действий",
  rawKey: "Исходное название",
  channelId: "Источник привлечения",
  action: "Действие",
  eventId: "Проверенное событие интеграции",
  contactId: "Контакт клиента",
  threadId: "Диалог",
  text: "Текст сообщения",
  templateId: "Шаблон сообщения",
  variables: "Переменные шаблона",
  attachmentIds: "Файлы — идентификаторы",
  reservationId: "Резерв времени",
  currency: "Валюта",
  description: "Описание",
  returnUrl: "Адрес возврата после оплаты",
  callId: "Звонок",
  scriptVersion: "Версия сценария",
  periodFrom: "Начало периода",
  periodTo: "Конец периода",
  branchIds: "Филиалы",
  periodId: "Зарплатный период",
  employeeIds: "Сотрудники",
  accountingRunId: "Расчёт управленческого учёта",
  workDate: "Рабочая дата",
  hours: "Часы",
  shifts: "Смены",
  source: "Основание записи табеля",
  approve: "Утвердить табель",
  priorLineId: "Корректируемое начисление",
  sourceEntity: "Вид основания",
  sourceRecordId: "Документ-основание",
  confirm: "Подтверждаю изменение",
  runId: "Расчёт зарплаты",
  confirmScope: "Подтверждаю весь состав расчёта",
  module: "Вид данных",
  effectiveFrom: "Действует с",
  effectiveTo: "Действует до",
  family: "Вид правил",
  oldPolicyId: "Предыдущая версия правил",
  newPolicyId: "Новая версия правил",
  basis: "Основание расчёта",
  previewRunId: "Предварительный расчёт",
  expectedWatermark: "Отметка данных предварительного расчёта",
  caseId: "Группа дублей",
  canonicalClientId: "Основная карточка клиента",
  previewHash: "Код проверенного предварительного результата",
  fieldResolution: "Данные итоговой карточки",
  sourceTenant: "Аккаунт системы-источника",
  sourceFileIds: "Файлы импорта — идентификаторы",
  checksums: "Контрольные суммы файлов",
  mappingVersion: "Версия сопоставления",
  records: "Записи импорта",
  backupReference: "Ссылка на резервную копию",
  userId: "Идентификатор учётной записи Corteza",
  employee: "Данные сотрудника",
  branches: "Назначения в филиалах",
  roles: "Роли доступа",
  destinationAccountId: "Касса получателя",
  incurredAt: "Дата расхода",
  allocation: "Распределение расхода",
  policyIds: "Версии правил атрибуции",
  metricIds: "Метрики",
  attributionRunId: "Расчёт атрибуции",
  value: "Номер телефона или адрес",
  primary: "Основной контакт",
  quantity: "Количество",
  clientProductUnitId: "Единица продукта клиента",
  retailItemId: "Товар",
  retailItems: "Товары",
  productTemplateId: "Шаблон продукта",
  unitPriceMinor: "Цена за единицу, ₽",
  visitItemId: "Позиция визита",
  productCode: "Код продукта",
  receivableId: "Обязательство клиента",
  saleItemId: "Позиция продажи",
  validFrom: "Назначение действует с",
  validTo: "Назначение действует до",
  canReceiveVisits: "Принимать визиты",
  externalId: "Идентификатор в исходной системе",
  data: "Данные записи",
  full_name: "Полное имя",
  position_id: "Должность",
  sales_specialization: "Специализация",
  phone: "Телефон",
  email: "Электронная почта",
  status: "Статус",
  hired_on: "Дата приёма",
  left_on: "Дата увольнения",
  birth_date: "Дата рождения",
  personal_discount_bps: "Личная скидка, %",
  responsible_employee_id: "Ответственный сотрудник",
  active: "Активно",
  name: "Название",
  code: "Код",
  group_name: "Группа",
  is_direct: "Прямой источник",
  is_unknown: "Неизвестный источник",
  source_system: "Система-источник",
  raw_key: "Исходное значение",
  normalized_key: "Нормализованное значение",
  channel_id: "Источник",
  category: "Категория",
  base_price_minor: "Базовая цена, ₽",
  duration_minutes: "Длительность, минут",
  resource_type_ids: "Типы аппаратов",
  requires_resource: "Требуется аппарат",
  is_promotion: "Акция",
  for_new_clients: "Для новых клиентов",
  price_minor: "Цена, ₽",
  branch_ids: "Филиалы",
  files: "Файлы — идентификаторы",
  bonus_balance_minor: "Бонусный баланс, ₽",
  first_source_id: "Первый источник",
  first_touchpoint_id: "Первое касание",
  first_source_known_at: "Дата определения источника",
  merged_into_id: "Основная карточка после объединения",
};
const choices: Record<string, string> = {
  link_thread: "Связать диалог со сделкой",
  transition: "Изменить этап",
  succeeded: "Завершено",
  failed: "Ошибка",
  pending: "Ожидает выполнения",
  running: "Выполняется",
  queued: "В очереди",
  unknown_effect: "Результат требует проверки",
  draft: "Черновик",
  published: "Опубликовано",
  calculated: "Рассчитано",
  approved: "Утверждено",
  closed: "Закрыто",
  open: "Открыто",
  posted: "Проведено",
  cancelled: "Отменено",
  admin: "Администратор",
  widget: "Онлайн-запись",
  integration: "Интеграция",
  import: "Импорт",
  phone: "Телефон",
  email: "Почта",
  messenger: "Мессенджер",
  service: "Услуга",
  retail: "Товар",
  package: "Абонемент",
  certificate: "Сертификат",
  work_interval: "Рабочий интервал",
  work: "Работа",
  break: "Перерыв",
  absence: "Отсутствие",
  maintenance: "Обслуживание",
  move: "Перенести",
  cancel: "Отменить",
  restore: "Восстановить списание",
  expire: "Завершить срок",
  resolve: "Найти сопоставление",
  check: "Проверить подключение",
  message: "Сообщение",
  call: "Звонок",
  new_sale: "Новая продажа",
  repayment: "Погашение долга",
  existing_product: "Купленный продукт",
  create_period: "Создать период",
  record_attendance: "Записать табель",
  calculate: "Рассчитать",
  adjust_prior: "Скорректировать прошлое начисление",
  preview: "Предварительная проверка",
  activate: "Применить расчёт",
  apply: "Применить импорт",
  scan: "Найти дубли",
  merge: "Объединить карточки",
  expense: "Расход",
  transfer: "Перемещение денег",
  payroll_payout: "Выплата зарплаты",
  accounting: "Управленческий учёт",
  attribution: "Атрибуция источников",
  payroll: "Зарплата",
  sales: "Продажи",
  cash: "Оплаты",
  revenue: "Выручка",
  debt: "Долг",
  active: "Работает",
  inactive: "Не работает",
  lead: "Сделки",
  farmer: "Работа с клиентами",
  hunter: "Привлечение",
  master: "Мастер",
  clients: "Клиенты",
  channels: "Источники",
  services: "Услуги",
  source_aliases: "Сопоставления источников",
  retail_items: "Товары",
  booking_policies: "Правила записи",
  sales_policies: "Правила продаж",
  accounting_policies: "Правила учёта",
  attribution_policies: "Правила атрибуции",
  motivation_schemes: "Схемы мотивации",
  automation_rules: "Правила автоматизации",
  refund_items: "Позиции возврата",
  money_movements: "Движения денег",
  receivables: "Обязательства",
  accounting_entries: "Факты управленческого учёта",
  yclients: "Импорт",
  amocrm: "amoCRM",
  platrum: "Platrum",
  test: "Тестовые данные",
};
export const fieldLabel = (name: string, schema?: JsonSchema) =>
  schema?.title ?? labels[name] ?? "Дополнительный параметр";
export const choiceLabel = (value: unknown) =>
  choices[String(value)] ?? String(value);
export const isMoney = (name: string) => /Minor$|_minor$/.test(name);
export const isPercent = (name: string) => /Bps$|_bps$/.test(name);
export const hiddenField = (name: string) =>
  [
    "networkId",
    "network_id",
    "expectedRevision",
    "expectedLeadRevision",
    "requireFullSettlement",
    "expectedMovementRevision",
  ].includes(name);

/** Keep prefilled workflow metadata in the request without exposing it in the operator form. */
export function commandFieldVisible(code: string, path: string, name: string) {
  if (code === "WF-01" && !path && name === "nameClassification") return false;
  if (["requireFullSettlement", "moneyMovementId", "expectedMovementRevision"].includes(name)) return false;
  if (
    !path &&
    ["WF-08", "WF-09"].includes(code) &&
    ["certificateIntentId", "certificateTarget"].includes(name)
  )
    return false;
  if (!path && code === "WF-09" && name === "mode") return false;
  if (code === "WF-08") {
    if (/^items\.\d+$/.test(path))
      return !["visitItemId", "productCode"].includes(name);
    if (!path)
      return ![
        "sourceId",
        "installments",
        "note",
        "salesPolicyId",
        "accountingPolicyId",
        "visitId",
        "number",
        "soldAt",
      ].includes(name);
    if (path === "payment")
      return ![
        "visitId",
        "policyId",
        "occurredAt",
        "connectionId",
        "providerPaymentId",
        "paymentIntentId",
      ].includes(name);
  }
  if (code === "WF-09" && !path)
    return ![
      "saleId",
      "visitId",
      "policyId",
      "occurredAt",
      "connectionId",
      "providerPaymentId",
      "paymentIntentId",
    ].includes(name);
  return true;
}

export function saleItemWithKind(item: Record<string, unknown>, kind: unknown) {
  if (item.kind === kind) return { ...item };
  const {
    serviceId: _serviceId,
    retailItemId: _retailItemId,
    productTemplateId: _productTemplateId,
    visitItemId: _visitItemId,
    productCode: _productCode,
    unitPriceMinor: _unitPriceMinor,
    ...common
  } = item;
  return { ...common, kind };
}

const references: Record<string, string> = {
  clientId: "clients",
  canonicalClientId: "clients",
  client_id: "clients",
  branchId: "branches",
  branchIds: "branches",
  branch_ids: "branches",
  employeeId: "employees",
  employeeIds: "employees",
  sellerId: "employees",
  responsibleEmployeeId: "employees",
  responsible_employee_id: "employees",
  serviceId: "services",
  resourceId: "resources",
  leadId: "leads",
  visitId: "visits",
  saleId: "sales",
  sourceId: "channels",
  channelId: "channels",
  channel_id: "channels",
  stateId: "lifecycle_states",
  declineReasonId: "decline_reasons",
  cashAccountId: "cash_accounts",
  destinationAccountId: "cash_accounts",
  categoryId: "finance_categories",
  paymentIntentId: "payment_intents",
  receivableId: "receivables",
  connectionId: "integration_connections",
  eventId: "integration_events",
  productId: "client_products",
  clientProductUnitId: "client_product_units",
  movementId: "product_movements",
  seriesId: "booking_series",
  intervalId: "work_intervals",
  ruleId: "automation_rules",
  actionId: "scheduled_actions",
  contactId: "client_contacts",
  threadId: "communication_threads",
  templateId: "message_templates",
  reservationId: "reservations",
  callId: "calls",
  periodId: "payroll_periods",
  runId: "payroll_runs",
  priorLineId: "payroll_lines",
  accountingRunId: "calculation_runs",
  attributionRunId: "calculation_runs",
  previewRunId: "calculation_runs",
  caseId: "duplicate_cases",
  productTemplateId: "product_templates",
  retailItemId: "retail_items",
  visitItemId: "visit_items",
  saleItemId: "sale_items",
  position_id: "positions",
  policyIds: "attribution_policies",
  metricIds: "analytics_metrics",
  salesPolicyId: "sales_policies",
  accountingPolicyId: "accounting_policies",
  resource_type_ids: "resource_types",
  first_source_id: "channels",
  first_touchpoint_id: "touchpoints",
  merged_into_id: "clients",
};
export function referenceModule(
  name: string,
  code: string,
  values: Record<string, unknown>,
): string | undefined {
  if (name === "recordId")
    return typeof values.module === "string"
      ? values.module
      : typeof values.entityKind === "string"
        ? values.entityKind
        : undefined;
  if (name === "sourceRecordId")
    return String(values.sourceEntity ?? "") || undefined;
  if (["oldPolicyId", "newPolicyId"].includes(name))
    return (
      {
        accounting: "accounting_policies",
        attribution: "attribution_policies",
        payroll: "motivation_schemes",
      } as Record<string, string>
    )[String(values.family)];
  if (name === "policyId")
    return ["WF-04", "WF-05", "WF-07"].includes(code)
      ? "booking_policies"
      : ["WF-09", "WF-19"].includes(code)
        ? "sales_policies"
        : code === "WF-33"
          ? "attribution_policies"
          : "accounting_policies";
  return references[name];
}
const primary: Record<string, string[]> = {
  "WF-01": ["lastName", "firstName", "middleName", "contacts"],
  "WF-02": [
    "clientId",
    "lastName",
    "firstName",
    "middleName",
    "contacts",
    "sourceId",
    "branchId",
    "serviceId",
    "preferredAt",
  ],
  "WF-04": [
    "mode",
    "clientId",
    "branchId",
    "leadId",
    "sourceId",
    "employeeId",
    "startsAt",
    "kind",
    "items",
  ],
  "WF-07": [
    "clientId",
    "branchId",
    "leadId",
    "sourceId",
    "employeeId",
    "items",
    "startsAtList",
  ],
  "WF-08": ["clientId", "leadId", "branchId", "items", "sellerId", "bonus", "payment"],
  "WF-09": ["clientId", "cashAccountId", "categoryId", "amountMinor"],
  "WF-16": ["mode", "sourceSystem", "rawKey", "channelId", "reason"],
  "WF-17": ["action", "connectionId", "eventId"],
  "WF-21": ["eventId", "callId", "connectionId"],
  "WF-29": ["employeeId", "userId", "employee", "branches"],
};
export function mainFields(
  code: string,
  required: string[],
  values: Record<string, unknown>,
) {
  return new Set([
    ...(primary[code] ?? []),
    ...required,
    ...["mode", "kind", "module", "family", "basis", "purpose"],
    ...(code === "WF-01" && values.clientId ? ["clientId"] : []),
  ]);
}
export function initialRequest(
  code: string,
  networkId: string,
  branchId: string,
  initial: Record<string, unknown>,
): Record<string, unknown> {
  const defaults: Record<string, Record<string, unknown>> = {
    "WF-01": initial.clientId
      ? {}
      : { contacts: [{ kind: "phone", value: "", primary: true }] },
    "WF-04": { items: [{ serviceId: "", quantity: "1" }], sumDurations: true },
    "WF-07": { items: [{ serviceId: "", quantity: "1" }], startsAtList: [""] },
    "WF-29": initial.employeeId
      ? {}
      : {
          employee: { status: "active" },
          branches: branchId ? [{ branchId, canReceiveVisits: true }] : [],
        },
    "WF-09": { mode: "cash" },
    "WF-08": {
      items: [{ kind: "service", serviceId: "", quantity: "1" }],
      payment: {},
    },
    "WF-19": { currency: "RUB" },
  };
  return {
    ...defaults[code],
    ...(code !== "WF-02" && branchId ? { branchId } : {}),
    ...initial,
    networkId,
  };
}
export function needsReview(_code: string, _values: Record<string, unknown>) {
  return false;
}
export const revisionTarget: Record<string, [string, string]> = {
  "WF-01": ["clientId", "clients"],
  "WF-02": ["clientId", "clients"],
  "WF-03": ["leadId", "leads"],
  "WF-04": ["intervalId", "work_intervals"],
  "WF-05": ["visitId", "visits"],
  "WF-06": ["visitId", "visits"],
  "WF-29": ["employeeId", "employees"],
};
