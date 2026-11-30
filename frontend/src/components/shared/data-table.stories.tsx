import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { DataTable, type DataColumn } from "./data-table";
import { StatusBadge } from "./status-badge";
import { Pagination } from "./pagination";
import type { RecordData } from "@/lib/types";

const columns: DataColumn[] = [
  {
    key: "full_name",
    label: "Клиент",
    render: (record) => (
      <a className="text-link" href={`#demo-${record.recordID}`}>
        {String(record.full_name)}
      </a>
    ),
  },
  { key: "phone", label: "Телефон" },
  {
    key: "category",
    label: "Категория",
    render: (record) => (
      <StatusBadge label={String(record.category)} tone="info" />
    ),
  },
  { key: "branch", label: "Филиал" },
];
const records: RecordData[] = [
  {
    recordID: "101",
    module: "clients",
    revision: 1,
    full_name: "Анна Примерова",
    phone: "+7 000 000-00-01",
    category: "Новый клиент",
    branch: "Демо — Центр",
  },
  {
    recordID: "102",
    module: "clients",
    revision: 1,
    full_name: "Мария Демонстрационная",
    phone: "+7 000 000-00-02",
    category: "Постоянный",
    branch: "Демо — Север",
  },
];
const meta = {
  title: "Общие/Таблица",
  component: DataTable,
  decorators: [
    (Story) => (
      <main className="story-container">
        <h1 className="sr-only">Примеры таблицы</h1>
        <Story />
      </main>
    ),
  ],
  args: {
    columns,
    records,
    caption: "Вымышленные клиенты для демонстрации",
    onRetry: fn(),
  },
} satisfies Meta<typeof DataTable>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Populated: Story = {};
export const Empty: Story = {
  args: { records: [], emptyTitle: "Клиенты не найдены" },
};
export const Loading: Story = { args: { records: [], loading: true } };
export const Error: Story = {
  args: {
    error: "Соединение прервалось. Проверьте подключение и повторите попытку.",
  },
};
export const WithPagination: Story = {
  render: (args) => (
    <div className="min-w-0 rounded-xl border bg-card shadow-sm">
      <DataTable {...args} />
      <Pagination
        inset
        total={args.records.length ? 82 : 0}
        offset={args.records.length ? 20 : 0}
        limit={20}
        onChange={fn()}
        onPageSizeChange={fn()}
      />
    </div>
  ),
};
export const EmptyWithPagination: Story = {
  ...WithPagination,
  args: { records: [], emptyTitle: "Клиенты не найдены" },
};
