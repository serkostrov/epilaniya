export type ListDefinition = {
  module: string;
  title: string;
  description: string;
  columns: string[];
  dateField?: string;
  branchField?: string;
  statusField?: string;
  defaultFilters?: Record<string, string>;
  actions?: string[];
  primaryAction?: string;
};
export const lists: Record<string, ListDefinition> = {
  clients: {
    module: "clients",
    title: "Клиенты",
    description: "Единая клиентская база вашей сети",
    columns: [
      "full_name",
      "last_name",
      "first_name",
      "middle_name",
      "responsible_employee_id",
      "first_source_id",
      "personal_discount_bps",
      "active",
    ],
    statusField: "active",
    actions: ["WF-26"],
    primaryAction: "WF-01",
  },
  sales: {
    module: "leads",
    title: "Продажи",
    description: "Сделки, договорённости и следующие шаги",
    columns: [
      "client_id",
      "stage_id",
      "source_id",
      "responsible_employee_id",
      "next_contact_at",
    ],
    branchField: "branch_id",
    dateField: "createdAt",
    actions: ["WF-08"],
    primaryAction: "WF-02",
  },
  debts: {
    module: "receivables",
    title: "Долги и рассрочки",
    description: "Обязательства клиентов и сроки платежей",
    columns: [
      "client_id",
      "origin_branch_id",
      "due_at",
      "amount_minor",
      "outstanding_minor",
      "state",
    ],
    dateField: "due_at",
    branchField: "origin_branch_id",
    statusField: "state",
    primaryAction: "WF-09",
  },
  employees: {
    module: "employees",
    title: "Сотрудники",
    description: "Команда, специализация и доступ к филиалам",
    columns: ["full_name", "position_id", "phone", "email", "status"],
    statusField: "status",
    defaultFilters: { status: "active" },
    primaryAction: "WF-29",
    actions: ["WF-22", "WF-23"],
  },
  finance: {
    module: "money_movements",
    title: "Финансы",
    description: "Поступления, расходы и перемещения денег",
    columns: [
      "occurred_at",
      "kind",
      "cash_account_id",
      "client_id",
      "amount_minor",
      "state",
    ],
    dateField: "occurred_at",
    branchField: "cash_branch_id",
    statusField: "kind",
    primaryAction: "WF-30",
    actions: ["WF-09", "WF-28", "WF-31"],
  },
  hints: {
    module: "sales_tasks",
    title: "Задачи и подсказки",
    description: "Рабочие ситуации, которым нужно внимание",
    columns: ["title", "client_id", "due_at", "done_at"],
    dateField: "due_at",
    branchField: "branch_id",
    actions: ["WF-13", "WF-15"],
    primaryAction: "WF-14",
  },
  booking: {
    module: "booking_links",
    title: "Онлайн-запись",
    description: "Источники и параметры именованных ссылок",
    columns: [
      "name",
      "slug",
      "branch_id",
      "service_id",
      "channel_id",
      "active",
    ],
    branchField: "branch_id",
    statusField: "active",
  },
  channels: {
    module: "channels",
    title: "Каналы",
    description: "Источники привлечения и их сопоставления",
    columns: ["name", "code", "group_name", "is_direct", "active"],
    statusField: "active",
    actions: ["WF-16", "WF-32", "WF-33"],
  },
};
export const moduleActions: Record<string, string[]> = {
  clients: ["WF-01", "WF-04", "WF-08", "WF-09", "WF-12", "WF-18"],
  leads: ["WF-03", "WF-04", "WF-08"],
  visits: ["WF-05", "WF-06", "WF-09"],
  sales: ["WF-09", "WF-11"],
  receivables: ["WF-09"],
  client_products: ["WF-10"],
  employees: ["WF-29", "WF-22"],
  integration_connections: ["WF-17"],
  calls: ["WF-21"],
  payroll_periods: ["WF-22", "WF-23"],
  duplicate_cases: ["WF-26"],
};
export const actionLabels: Record<string, string> = {
  "WF-01": "Добавить клиента",
  "WF-02": "Новая сделка",
  "WF-03": "Изменить этап",
  "WF-04": "Новая запись",
  "WF-05": "Перенести или отменить",
  "WF-06": "Изменить статус",
  "WF-07": "Серия записей",
  "WF-08": "Продажа и оплата",
  "WF-09": "Принять оплату",
  "WF-10": "Изменить продукт",
  "WF-11": "Оформить возврат",
  "WF-12": "Обновить показатели",
  "WF-13": "Обновить подсказки",
  "WF-14": "Запланировать действие",
  "WF-15": "Выполнить отложенные действия",
  "WF-16": "Сопоставить источник",
  "WF-17": "Проверить подключение",
  "WF-18": "Сообщение или звонок",
  "WF-19": "Запросить онлайн-оплату",
  "WF-20": "Обработать звонок",
  "WF-21": "Разбор звонка",
  "WF-22": "Табель и начисления",
  "WF-23": "Закрыть зарплатный период",
  "WF-24": "Опубликовать правила",
  "WF-25": "Сравнить и пересчитать",
  "WF-26": "Работа с дублями",
  "WF-27": "Импортировать данные",
  "WF-28": "Сверить учёт",
  "WF-29": "Сотрудник и доступ",
  "WF-30": "Расход или перемещение",
  "WF-31": "Рассчитать учёт",
  "WF-32": "Рассчитать атрибуцию",
  "WF-33": "Рассчитать аналитику",
};
export const settingsGroups = [
  {
    title: "Онлайн-запись",
    description: "Ссылки записи и карты филиалов",
    modules: ["booking_links"],
  },
  {
    title: "Сеть и филиалы",
    description: "Структура сети, адреса и рабочие часы",
    modules: ["networks", "cities", "branches", "work_intervals"],
  },
  {
    title: "Услуги и ресурсы",
    description: "Прайс, аппараты и специализация",
    modules: [
      "services",
      "service_offers",
      "resource_types",
      "resources",
      "employee_services",
      "retail_items",
    ],
  },
  {
    title: "Продукты",
    description: "Абонементы, сертификаты и состав услуг",
    modules: ["product_templates", "product_template_items"],
  },
  {
    title: "Финансы и мотивация",
    description: "Кассы, статьи, начисления и планы",
    modules: [
      "cash_accounts",
      "finance_categories",
      "motivation_schemes",
      "motivation_components",
      "employee_motivation",
      "employee_targets",
      "analytics_metrics",
    ],
  },
  {
    title: "Команда и права",
    description: "Должности и назначения сотрудников",
    modules: ["positions", "employees", "employee_branches"],
  },
  {
    title: "Справочники",
    description: "Этапы, категории, источники и шаблоны",
    modules: [
      "lifecycle_states",
      "lifecycle_transitions",
      "decline_reasons",
      "client_categories",
      "visit_categories",
      "channels",
      "source_aliases",
      "message_templates",
      "automation_rules",
    ],
  },
  {
    title: "Версии правил",
    description: "Черновики, публикация и история изменений",
    modules: [
      "booking_policies",
      "sales_policies",
      "accounting_policies",
      "attribution_policies",
    ],
  },
  {
    title: "Интеграции и аудит",
    description: "Подключения, события и история действий",
    modules: [
      "integration_connections",
      "providers",
      "audit_events",
      "business_operations",
      "config_releases",
      "import_runs",
      "duplicate_cases",
    ],
  },
];
export function contextualRequest(
  module: string,
  record: Record<string, unknown>,
) {
  const mapping: Record<string, string> = {
    clients: "clientId",
    leads: "leadId",
    visits: "visitId",
    sales: "saleId",
    employees: "employeeId",
    client_products: "productId",
    integration_connections: "connectionId",
    calls: "callId",
    payroll_periods: "periodId",
    duplicate_cases: "caseId",
  };
  const value: Record<string, unknown> = {};
  if (mapping[module]) value[mapping[module]] = record.recordID;
  for (const [field, name] of Object.entries({
    client_id: "clientId",
    branch_id: "branchId",
    employee_id: "employeeId",
    sale_id: "saleId",
  }))
    if (record[field]) value[name] = record[field];
  value.expectedRevision = record.revision;
  return value;
}
