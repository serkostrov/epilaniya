import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import type { RecordData } from "@/lib/types";
import { TaskBoard } from "./task-board";

const task = (values: Record<string, unknown>): RecordData => ({
  recordID: String(values.recordID ?? "demo-task"),
  module: "sales_tasks",
  revision: 1,
  ...values,
});

const records = [
  task({
    recordID: "task-overdue",
    title: "Перезвонить после консультации",
    due_at: "2026-09-12T08:00:00.000Z",
  }),
  task({
    recordID: "task-today",
    title: "Подтвердить запись",
    due_at: "2026-09-13T10:00:00.000Z",
  }),
  task({
    recordID: "task-later",
    title: "Подготовить предложение",
    due_at: "2026-09-15T10:00:00.000Z",
  }),
  task({
    recordID: "task-no-deadline",
    title: "Уточнить предпочтения клиента",
  }),
  task({
    recordID: "task-done",
    title: "Отправить памятку",
    due_at: "2026-09-11T10:00:00.000Z",
    done_at: "2026-09-12T10:00:00.000Z",
  }),
];

const meta = {
  title: "Задачи/Доска",
  component: TaskBoard,
  parameters: { layout: "padded" },
  args: {
    records,
    loading: false,
    timeZone: "Europe/Moscow",
    today: "2026-09-13",
    branches: [],
    fields: [],
    onSelect: () => undefined,
    hasMore: false,
    loaded: records.length,
    onLoadMore: () => undefined,
    loadingMore: false,
  },
} satisfies Meta<typeof TaskBoard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MixedBuckets: Story = {};
