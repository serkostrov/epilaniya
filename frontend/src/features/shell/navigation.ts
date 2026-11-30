import {
  Building2,
  Calculator,
  CopyCheck,
  CalendarDays,
  CircleHelp,
  ContactRound,
  MessageCircle,
  LayoutDashboard,
  Settings2,
  Sparkles,
  Target,
  TrendingUp,
  Wallet,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

export type NavigationItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  group: string;
  modules: string[];
};
/** Display navigation only. All reads and commands remain authorized by the server. */
export const navigation: NavigationItem[] = [
  {
    href: "/overview",
    label: "Обзор сети",
    icon: LayoutDashboard,
    group: "Работа",
    modules: ["visits", "clients", "sales_tasks"],
  },
  {
    href: "/calendar",
    label: "Журнал",
    icon: CalendarDays,
    group: "Работа",
    modules: ["visits"],
  },
  {
    href: "/leads",
    label: "Сделки",
    icon: Target,
    group: "Работа",
    modules: ["leads"],
  },
  {
    href: "/clients",
    label: "Клиенты",
    icon: ContactRound,
    group: "Работа",
    modules: ["clients"],
  },
  {
    href: "/communications",
    label: "Переписка",
    icon: MessageCircle,
    group: "Работа",
    modules: ["communication_threads"],
  },
  {
    href: "/duplicates",
    label: "Дубли клиентов",
    icon: CopyCheck,
    group: "Управление",
    modules: ["duplicate_cases"],
  },
  {
    href: "/employees",
    label: "Сотрудники",
    icon: Building2,
    group: "Управление",
    modules: ["employees"],
  },
  {
    href: "/finance",
    label: "Финансы",
    icon: Wallet,
    group: "Управление",
    modules: ["money_movements", "cash_accounts", "sales", "receivables"],
  },
  {
    href: "/payroll",
    label: "Расчёт зарплат",
    icon: Calculator,
    group: "Управление",
    modules: [
      "payroll_lines",
      "payroll_periods",
      "payroll_rules",
      "payroll_criteria",
      "motivation_schemes",
      "employee_motivation",
      "attendance_records",
      "payroll_adjustments",
    ],
  },
  {
    href: "/hints",
    label: "Задачи",
    icon: Sparkles,
    group: "Управление",
    modules: ["sales_tasks", "automation_rules"],
  },
  {
    href: "/channels",
    label: "Каналы",
    icon: TrendingUp,
    group: "Каналы",
    modules: ["channels"],
  },
  {
    href: "/instructions",
    label: "Инструкции",
    icon: CircleHelp,
    group: "Система",
    modules: ["visits", "clients", "communication_threads"],
  },
  {
    href: "/settings",
    label: "Настройки",
    icon: Settings2,
    group: "Система",
    modules: [
      "networks",
      "branches",
      "services",
      "product_templates",
      "booking_policies",
    ],
  },
];

export const fallbackNavigationIcon = CircleHelp;

export const masterScheduleNavigation: NavigationItem[] = [
  { href: "/calendar", label: "Моё расписание", icon: CalendarDays, group: "Работа", modules: [] },
  { href: "/my-payroll", label: "Зарплата", icon: Wallet, group: "Работа", modules: [] },
];
