import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { VisitHistoryEvents } from "./visit-history";
const meta = {
  title: "Журнал/История изменений записи",
  component: VisitHistoryEvents,
  decorators: [
    (Story) => (
      <div className="max-w-[650px] p-5">
        <Story />
      </div>
    ),
  ],
  args: {
    timeZone: "Europe/Moscow",
    events: [
      {
        id: "audit:3",
        occurredAt: "2026-09-30T10:00:00Z",
        author: { name: "Анна Демонстрационная" },
        action: "correct",
        label: "Запись исправлена",
        reason: "Клиент попросил перенести время",
        changes: [
          {
            field: "starts_at",
            label: "Начало",
            type: "T",
            before: "2026-09-30T10:00:00Z",
            after: "2026-10-01T11:00:00Z",
          },
        ],
      },
      {
        id: "audit:2",
        occurredAt: "2026-09-30T09:00:00Z",
        author: { name: "Анна Демонстрационная" },
        action: "correct",
        label: "Запись исправлена",
        changes: [
          {
            field: "state_id",
            label: "Статус",
            before: "Ожидание",
            after: "Подтверждён",
          },
          {
            field: "note",
            label: "Комментарий",
            before: null,
            after: "Просит связаться после 12:00",
          },
        ],
      },
      {
        id: "created:1",
        occurredAt: "2026-09-29T08:00:00Z",
        author: { name: "Система" },
        action: "imported",
        label: "Запись импортирована",
        changes: [],
      },
    ],
  },
} satisfies Meta<typeof VisitHistoryEvents>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Changes: Story = {};
