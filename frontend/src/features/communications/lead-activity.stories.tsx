import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { LeadActivityView, type LeadActivity } from "./lead-activity";

const events: LeadActivity[] = [
  {
    id: "lead-created",
    kind: "lead_created",
    occurredAt: "2026-09-12T08:00:00.000Z",
    data: {},
  },
  {
    id: "message-in",
    kind: "messages",
    occurredAt: "2026-09-12T08:04:00.000Z",
    data: {
      recordID: "message-in",
      direction: "in",
      text: "Здравствуйте! Хочу записаться на лазерную эпиляцию.",
      occurred_at: "2026-09-12T08:04:00.000Z",
      state: "delivered",
    },
  },
  {
    id: "stage-changed",
    kind: "stage_changed",
    occurredAt: "2026-09-12T08:06:00.000Z",
    data: { from: "Новая", to: "Связались" },
  },
  {
    id: "call-out",
    kind: "calls",
    occurredAt: "2026-09-12T08:11:00.000Z",
    data: { direction: "out", duration_seconds: 186 },
  },
  {
    id: "message-out",
    kind: "messages",
    occurredAt: "2026-09-12T08:15:00.000Z",
    data: {
      recordID: "message-out",
      direction: "out",
      text: "Записала вас на удобное время. Напоминание пришлю заранее.",
      occurred_at: "2026-09-12T08:15:00.000Z",
      state: "read",
    },
  },
  {
    id: "visit-created",
    kind: "visits",
    occurredAt: "2026-09-12T08:20:00.000Z",
    data: { starts_at: "2026-09-14T12:00:00.000Z" },
  },
  {
    id: "sale-created",
    kind: "sales",
    occurredAt: "2026-09-12T08:25:00.000Z",
    data: { total_minor: "650000" },
  },
];

const meta = {
  title: "CRM/Сделка/История",
  component: LeadActivityView,
  parameters: { layout: "fullscreen" },
  args: {
    events,
    timeZone: "Europe/Moscow",
  },
} satisfies Meta<typeof LeadActivityView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MixedActivity: Story = {};
