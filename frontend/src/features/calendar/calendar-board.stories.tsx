import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CalendarBoard, type CalendarAppointment } from "./calendar-board";

const appointments: CalendarAppointment[] = [
  {
    id: "demo-1",
    title: "Анна Примерова",
    subtitle: "Лазерная эпиляция · 60 мин",
    startsAt: "2026-09-11T06:00:00Z",
    endsAt: "2026-09-11T07:00:00Z",
    resourceId: "demo-r1",
    employeeId: "demo-e1",
    tone: "success",
    statusLabel: "Подтверждён",
  },
  {
    id: "demo-2",
    title: "Мария Демонстрационная",
    subtitle: "Комплекс · 90 мин",
    startsAt: "2026-09-11T08:00:00Z",
    endsAt: "2026-09-11T09:30:00Z",
    resourceId: "demo-r2",
    employeeId: "demo-e2",
    tone: "info",
    statusLabel: "Запланирован",
  },
  {
    id: "demo-3",
    title: "Елена Тестовая",
    subtitle: "Консультация · 30 мин",
    startsAt: "2026-09-11T07:30:00Z",
    endsAt: "2026-09-11T08:00:00Z",
    resourceId: "demo-r1",
    employeeId: "demo-e1",
    tone: "warning",
    statusLabel: "Ожидает подтверждения",
  },
];
const meta = {
  title: "Журнал/Календарь",
  component: CalendarBoard,
  decorators: [
    (Story) => (
      <main className="story-container">
        <h1 className="sr-only">Примеры календаря</h1>
        <p className="mb-4 text-sm text-muted-foreground">
          Вымышленные клиенты и записи для проверки календаря.
        </p>
        <Story />
      </main>
    ),
  ],
  args: {
    date: "2026-09-11",
    view: "day",
    timeZone: "Europe/Moscow",
    appointments,
    resources: [
      { id: "demo-r1", name: "Аппарат 1" },
      { id: "demo-r2", name: "Аппарат 2" },
    ],
    employees: [
      { id: "demo-e1", name: "Мастер 1" },
      { id: "demo-e2", name: "Мастер 2" },
    ],
    onSlotClick: fn(),
    onAppointmentClick: fn(),
  },
} satisfies Meta<typeof CalendarBoard>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Day: Story = {};
export const Week: Story = { args: { view: "week" } };
export const List: Story = { args: { view: "list" } };
export const Empty: Story = { args: { appointments: [] } };
export const FreeSlot: Story = {
  args: { onSlotClick: fn() },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const slot = canvas.getByRole("button", {
      name: "Создать запись: 11 сентября, 08:15, Мастер 1",
    });
    await userEvent.hover(slot);
    slot.focus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onSlotClick).toHaveBeenCalledWith({
      date: "2026-09-11",
      time: "08:15",
      employeeId: "demo-e1",
    });
    await expect(
      canvas.queryByRole("button", {
        name: "Создать запись: 11 сентября, 09:00, Мастер 1",
      }),
    ).toBeNull();
  },
};
export const WithoutEmployeeLink: Story = {
  args: {
    employees: [],
    appointments: [],
    pointVisits: [
      {
        id: "demo-point",
        startsAtLocal: "2026-09-11T12:30:00",
        employeeName: "Анна",
        title: "Клиент",
        service: "Услуга",
      },
    ],
    onSlotClick: fn(),
  },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(
      within(canvasElement).getByRole("button", {
        name: "Создать запись: 11 сентября, 12:15, Анна",
      }),
    );
    await expect(args.onSlotClick).toHaveBeenCalledWith({
      date: "2026-09-11",
      time: "12:15",
    });
  },
};
export const ReadOnly: Story = { args: { onSlotClick: undefined } };
export const Overlapping: Story = {
  args: {
    appointments: [
      ...appointments,
      {
        ...appointments[0],
        id: "demo-overlap",
        title: "Вторая запись — пример",
        startsAt: "2026-09-11T06:30:00Z",
        endsAt: "2026-09-11T07:30:00Z",
        tone: "warning",
      },
    ],
  },
};
export const WeekArchiveOverlap: Story = {
  args: {
    view: "week",
    archiveVisits: [
      {
        id: "demo-archive-1",
        startsAtLocal: "2026-09-07T09:00:00",
        employeeName: "Специалист из источника",
        title: "Клиент 1",
        service: "Услуга из источника",
      },
      {
        id: "demo-archive-2",
        startsAtLocal: "2026-09-07T09:05:00",
        employeeName: "Специалист из источника",
        title: "Клиент 2",
        service: "Услуга из источника",
      },
    ],
    onArchiveClick: fn(),
  },
};
export const Overnight: Story = {
  args: {
    appointments: [
      {
        ...appointments[0],
        id: "demo-night",
        startsAt: "2026-09-10T20:30:00Z",
        endsAt: "2026-09-10T22:00:00Z",
      },
    ],
  },
};
