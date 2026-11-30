import { useState, type ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn, expect, userEvent, within } from "storybook/test";
import { CalendarRescheduleBar } from "./calendar-reschedule-ui";
import { CalendarBoard, type CalendarSlot } from "./calendar-board";
import { rescheduleDestination } from "./calendar-reschedule-model";
const meta = {
  title: "Журнал/Перенос записи",
  component: CalendarRescheduleBar,
  args: {
    client: "Мария Примерова",
    services: "Демонстрационный комплекс",
    sourceEmployee: "Мастер Пример",
    sourceTime: "1 октября, 09:00–10:30",
    duration: 90,
    locked: false,
    onReturn: fn(),
    onCancel: fn(),
  },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof CalendarRescheduleBar>;
export default meta;
type Story = StoryObj<typeof meta>;
export const KeyboardReturn: Story = {
  render: (args) => (
    <main className="p-4">
      <CalendarRescheduleBar {...args} />
    </main>
  ),
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole("button", { name: "Вернуться к записи" }),
    );
    await expect(args.onReturn).toHaveBeenCalledOnce();
    await userEvent.click(
      canvas.getByRole("button", { name: "Отменить режим переноса" }),
    );
    await expect(args.onCancel).toHaveBeenCalledOnce();
  },
};
export const UnknownLocked: Story = {
  args: { locked: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole("button", { name: "Вернуться к записи" }),
    ).toBeDisabled();
    await expect(
      canvas.getByRole("button", { name: "Отменить режим переноса" }),
    ).toBeDisabled();
  },
};
export const CalendarGhost: Story = { render: (args) => <Preview {...args} /> };
function Preview(args: ComponentProps<typeof CalendarRescheduleBar>) {
  const [slot, setSlot] = useState<CalendarSlot | undefined>({
    date: "2026-10-01",
    time: "13:00",
    employeeId: "301",
  });
  const preview = slot
    ? rescheduleDestination(slot, "Europe/Moscow", 90)
    : undefined;
  return (
    <main className="calendar-page p-4">
      <CalendarBoard
        date="2026-10-01"
        view="day"
        timeZone="Europe/Moscow"
        appointments={[
          {
            id: "501",
            title: args.client,
            subtitle: "Мастер Пример · 90 мин",
            startsAt: "2026-10-01T06:00:00Z",
            endsAt: "2026-10-01T07:30:00Z",
            employeeId: "301",
          },
        ]}
        resources={[]}
        employees={[{ id: "301", name: "Мастер Пример" }]}
        workIntervals={[
          {
            id: "801",
            employeeId: "301",
            kind: "work",
            startsAt: "2026-10-01T06:00:00Z",
            endsAt: "2026-10-01T15:00:00Z",
          },
        ]}
        onAppointmentClick={fn()}
        reschedule={{
          locked: false,
          onPreview: setSlot,
          onSelect: setSlot,
          preview: preview
            ? {
                id: "preview",
                title: args.client,
                subtitle: "Демонстрационный комплекс · 90 мин",
                employeeId: "301",
                startsAt: preview.startsAt,
                endsAt: preview.endsAt,
              }
            : undefined,
        }}
      />
      <CalendarRescheduleBar {...args} />
    </main>
  );
}
