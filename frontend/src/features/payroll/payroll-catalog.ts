export const payrollTabs = [
  { id: "settlements", label: "Взаиморасчёты", view: "settlements" },
  { id: "day", label: "Расчёт за день", view: "day" },
  { id: "period", label: "Расчёт за период", view: "period" },
  {
    id: "rules",
    label: "Правила расчёта",
    module: "payroll_rules",
    columns: [
      "name",
      "branch_id",
      "version",
      "publication_state",
      "effective_from",
      "effective_to",
    ],
  },
  {
    id: "criteria",
    label: "Критерии расчёта",
    module: "payroll_criteria",
    columns: ["name", "branch_id", "version", "publication_state"],
  },
  {
    id: "schemes",
    label: "Схемы расчёта",
    module: "motivation_schemes",
    columns: [
      "name",
      "specialization",
      "version",
      "publication_state",
      "effective_from",
      "effective_to",
    ],
  },
  {
    id: "assignments",
    label: "Назначения сотрудникам",
    module: "employee_motivation",
    columns: [
      "employee_id",
      "branch_id",
      "scheme_id",
      "valid_from",
      "valid_to",
    ],
  },
  {
    id: "attendance",
    label: "Табель",
    module: "attendance_records",
    columns: ["employee_id", "branch_id", "work_date", "hours", "shifts"],
    dateField: "work_date",
  },
  {
    id: "adjustments",
    label: "Премии и штрафы",
    module: "payroll_adjustments",
    columns: [
      "employee_id",
      "branch_id",
      "kind",
      "amount_minor",
      "occurred_at",
      "reason",
      "state",
    ],
    dateField: "occurred_at",
  },
] as const;
export type PayrollTab = (typeof payrollTabs)[number];
export type PayrollRecordDefinition = {
  module: string;
  label: string;
  columns: readonly string[];
  dateField?: string;
};

export const payrollSchemeRules: PayrollRecordDefinition = {
  module: "payroll_scheme_rules",
  label: "Правила схемы",
  columns: ["scheme_id", "rule_id", "criterion_id", "sort_order", "branch_id"],
};

// These retain the finance lists' command actions and record-list behavior.
export const payrollTechnicalLists: Record<
  "periods" | "lines",
  import("@/features/records/catalog").ListDefinition
> = {
  periods: {
    module: "payroll_periods",
    title: "Финансы",
    description: "Расчёт зарплаты за период",
    columns: ["period_from", "period_to", "state", "active_run_id"],
    primaryAction: "WF-22",
    actions: ["WF-23", "WF-30"],
  },
  lines: {
    module: "payroll_lines",
    title: "Финансы",
    description: "Расшифровка начислений сотрудникам",
    columns: ["employee_id", "component_id", "base_minor", "amount_minor"],
    actions: ["WF-22", "WF-23"],
  },
};
