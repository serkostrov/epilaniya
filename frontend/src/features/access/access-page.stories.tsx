import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { AccessView } from "./access-page";
import type { AccessData } from "./access-utils";

const demoData: AccessData = {
  roles: [
    {
      roleID: "role-manager",
      handle: "manager",
      name: "Менеджер сети",
      description: "Работа с клиентами и расписанием",
      version: 4,
      protected: false,
      permissions: {
        actions: {
          "WF-01": "allow",
          "WF-04": "allow",
          "WF-08": "inherit",
          "WF-29": "deny",
        },
        readableModules: ["clients", "leads", "visits"],
        editableModules: ["clients"],
        operations: ["manual_duration"],
        allBranches: false,
        ownEmployeeOnly: true,
        allEmployees: false,
      },
    },
    {
      roleID: "role-owner",
      handle: "owner",
      name: "Собственник",
      description: "Полный доступ сети",
      version: 2,
      protected: false,
      permissions: {
        actions: {
          "WF-01": "allow",
          "WF-04": "allow",
          "WF-08": "allow",
          "WF-29": "allow",
        },
        readableModules: ["clients", "leads", "visits", "sales", "config"],
        editableModules: ["clients", "config"],
        operations: [
          "personal_discount",
          "manual_price",
          "manual_duration",
          "work_interval",
          "payroll_adjust_prior",
          "payroll_attendance",
          "payroll_approve_attendance",
          "payroll_create_period",
        ],
        allBranches: true,
        ownEmployeeOnly: false,
        allEmployees: true,
      },
    },
    {
      roleID: "role-system",
      handle: "system",
      name: "Система",
      description: "Служебная роль",
      version: 1,
      protected: true,
      permissions: {
        actions: {
          "WF-01": "inherit",
          "WF-04": "inherit",
          "WF-08": "inherit",
          "WF-29": "inherit",
        },
        readableModules: [],
        editableModules: [],
        operations: [],
        allBranches: false,
        ownEmployeeOnly: false,
        allEmployees: false,
      },
    },
  ],
  users: [
    {
      userId: "user-anna",
      name: "Анна Петрова",
      email: "anna@example.test",
      employeeId: "employee-anna",
      roles: ["role-manager"],
      version: 3,
    },
    {
      userId: "user-oleg",
      name: "Олег Смирнов",
      email: "oleg@example.test",
      employeeId: "employee-oleg",
      roles: ["role-owner"],
      version: 8,
    },
  ],
  catalog: {
    actions: [
      { code: "WF-01", label: "Создать клиента", group: "Клиенты" },
      { code: "WF-04", label: "Записать на услугу", group: "Расписание" },
      { code: "WF-08", label: "Создать продажу", group: "Финансы" },
      { code: "WF-29", label: "Управлять доступом", group: "Настройки" },
    ],
    modules: [
      { handle: "clients", label: "Клиенты", editable: true },
      { handle: "leads", label: "Сделки", editable: false },
      { handle: "visits", label: "Записи", editable: false },
      { handle: "sales", label: "Продажи", editable: false },
      { handle: "config", label: "Настройки", editable: true },
      { handle: "audit_log", label: "Журнал аудита", editable: false },
    ],
    operations: [
      { key: "personal_discount", label: "Изменять персональную скидку" },
      { key: "manual_price", label: "Изменять цену продажи вручную" },
      { key: "manual_duration", label: "Изменять длительность записи" },
      { key: "work_interval", label: "Настраивать рабочие интервалы" },
      {
        key: "payroll_adjust_prior",
        label: "Корректировать начисления прошлого периода",
      },
      { key: "payroll_attendance", label: "Вносить фактический табель" },
      {
        key: "payroll_approve_attendance",
        label: "Подтверждать табель",
      },
      {
        key: "payroll_create_period",
        label: "Создавать зарплатный период",
      },
    ],
  },
};

const meta = {
  title: "Настройки/Роли и доступ",
  component: AccessView,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <main className="mx-auto max-w-6xl p-6">
        <Story />
      </main>
    ),
  ],
  args: {
    data: demoData,
    onRoleSave: async () => true,
    onAssignRoles: async () => true,
  },
} satisfies Meta<typeof AccessView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Roles: Story = {};

export const Employees: Story = {
  name: "Сотрудники",
  play: async ({ canvasElement }) => {
    const employeesTab = canvasElement.querySelector<HTMLButtonElement>(
      '[role="tab"][data-state="inactive"]',
    );
    employeesTab?.click();
  },
};
