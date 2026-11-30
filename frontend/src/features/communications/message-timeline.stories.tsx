import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { MessageTimeline } from "./message-timeline";
const meta = {
  title: "CRM/Переписка",
  component: MessageTimeline,
  args: {
    timeZone: "Europe/Moscow",
    messages: [
      {
        recordID: "1",
        module: "messages",
        revision: 1,
        direction: "in",
        text: "Здравствуйте! Хочу записаться на консультацию.",
        occurred_at: "2026-09-12T08:00:00Z",
        state: "delivered",
      },
      {
        recordID: "2",
        module: "messages",
        revision: 1,
        direction: "out",
        text: "Добрый день! Удобно завтра в 12:00?",
        occurred_at: "2026-09-12T08:01:00Z",
        state: "read",
      },
      {
        recordID: "3",
        module: "messages",
        revision: 1,
        direction: "out",
        text: "Отправляем информацию о подготовке.",
        occurred_at: "2026-09-12T08:02:00Z",
        state: "failed",
        failure_code: "TEST_TIMEOUT",
      },
    ],
  },
} satisfies Meta<typeof MessageTimeline>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Conversation: Story = {};
export const Empty: Story = { args: { messages: [] } };
