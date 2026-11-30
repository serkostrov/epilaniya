import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { FilterBar, type FilterField } from "./filter-bar";

function Example({
  fields,
  initial = {},
}: {
  fields: FilterField[];
  initial?: Record<string, string>;
}) {
  const [value, setValue] = useState(initial);
  return (
    <main className="story-container">
      <h1 className="sr-only">Примеры фильтров</h1>
      <FilterBar fields={fields} value={value} onChange={setValue} />
      <p className="text-sm text-muted-foreground">
        Вымышленные параметры для проверки компонента.
      </p>
      <pre
        className="mt-6 overflow-auto text-sm"
        aria-label="Текущие значения фильтров"
      >
        {JSON.stringify(value, null, 2)}
      </pre>
    </main>
  );
}
const meta = { title: "Общие/Фильтры", component: Example } satisfies Meta<
  typeof Example
>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Clients: Story = {
  args: {
    fields: [
      {
        id: "q",
        type: "text",
        label: "Поиск клиента",
        placeholder: "Имя или телефон…",
      },
      {
        id: "category",
        type: "select",
        label: "Категория",
        options: [
          { value: "new", label: "Новый клиент" },
          { value: "regular", label: "Постоянный клиент" },
        ],
      },
    ],
  },
};
export const Finance: Story = {
  args: {
    initial: { from: "2026-09-01" },
    fields: [
      { id: "from", type: "date", label: "Период с" },
      { id: "to", type: "date", label: "Период по" },
      {
        id: "account",
        type: "select",
        label: "Касса",
        options: [
          { value: "demo-cash", label: "Демо — наличные" },
          { value: "demo-bank", label: "Демо — банк" },
        ],
      },
    ],
  },
};
export const Calendar: Story = {
  args: {
    fields: [
      { id: "date", type: "date", label: "Дата" },
      {
        id: "employee",
        type: "select",
        label: "Мастер",
        options: [
          { value: "demo-anna", label: "Анна Примерова" },
          { value: "demo-maria", label: "Мария Демонстрационная" },
        ],
      },
      {
        id: "resource",
        type: "select",
        label: "Аппарат",
        options: [
          { value: "demo-1", label: "Аппарат 1" },
          { value: "demo-2", label: "Аппарат 2" },
        ],
      },
    ],
  },
};
