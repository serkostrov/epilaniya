import type { Schema } from "@/lib/types";
import { canReadFinanceOverview } from "@/features/finance/finance-access";
import { canReadPayrollOverview, readablePayrollModule } from "./payroll-model";
import { payrollTabs } from "./payroll-catalog";

export const payrollGroups = [
  { id: "settlements", label: "Взаиморасчёты" },
  { id: "calculation", label: "Расчёт" },
  { id: "yclients", label: "YCLIENTS" },
  { id: "attendance", label: "Табель" },
  { id: "adjustments", label: "Премии и корректировки" },
  { id: "settings", label: "Настройки мотивации" },
] as const;
export type PayrollGroup = (typeof payrollGroups)[number]["id"];
export const payrollWorkspaceLeaves = [
  {
    id: "settlements",
    group: "settlements",
    kind: "overview",
    view: "settlements",
    label: "Взаиморасчёты",
  },
  {
    id: "day",
    group: "calculation",
    kind: "overview",
    view: "day",
    label: "День",
  },
  {
    id: "period",
    group: "calculation",
    kind: "overview",
    view: "period",
    label: "Период",
  },
  {
    id: "periods",
    group: "calculation",
    kind: "technical",
    module: "payroll_periods",
    label: "Ведомости",
  },
  {
    id: "lines",
    group: "calculation",
    kind: "technical",
    module: "payroll_lines",
    label: "Начисления",
  },
  {
    id: "yclients",
    group: "yclients",
    kind: "yclients",
    label: "YCLIENTS",
  },
  {
    id: "attendance",
    group: "attendance",
    kind: "attendance",
    module: "attendance_records",
    label: "Табель",
  },
  {
    id: "adjustments",
    group: "adjustments",
    kind: "adjustments",
    module: "payroll_adjustments",
    label: "Премии и корректировки",
  },
  {
    id: "schemes",
    group: "settings",
    kind: "schemes",
    module: "motivation_schemes",
    label: "Схемы",
  },
  {
    id: "rules",
    group: "settings",
    kind: "config",
    module: "payroll_rules",
    label: "Правила",
  },
  {
    id: "criteria",
    group: "settings",
    kind: "config",
    module: "payroll_criteria",
    label: "Критерии",
  },
  {
    id: "assignments",
    group: "settings",
    kind: "assignments",
    module: "employee_motivation",
    label: "Назначения",
  },
  {
    id: "analytics",
    group: "calculation",
    kind: "analytics",
    label: "Отчёт по сотрудникам",
  },
] as const;
export type PayrollLeaf = (typeof payrollWorkspaceLeaves)[number];
export function availablePayrollLeaves(schema: Schema): PayrollLeaf[] {
  return payrollWorkspaceLeaves.filter((leaf) => {
    if (leaf.kind === "yclients")
      return schema.permissions.payrollYclientsReport === true;
    if (leaf.kind === "analytics")
      return (
        canReadFinanceOverview(schema.actor) &&
        readablePayrollModule(schema, "employees")
      );
    if (leaf.kind === "overview") return canReadPayrollOverview(schema);
    if (leaf.kind === "technical" && !canReadFinanceOverview(schema.actor))
      return false;
    return readablePayrollModule(schema, leaf.module);
  });
}
export function payrollGroupForLeaf(id: string): PayrollGroup | undefined {
  return payrollWorkspaceLeaves.find((leaf) => leaf.id === id)?.group;
}
export function payrollDefinition(id: string) {
  return payrollTabs.find((tab) => tab.id === id);
}
