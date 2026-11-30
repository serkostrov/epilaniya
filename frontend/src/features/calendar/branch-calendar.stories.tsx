import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { BranchCalendar, type BranchAppointment } from "./branch-calendar";

const appointments: BranchAppointment[] = [
  {
    id: "demo-a",
    branchId: "a",
    title: "Клиент А",
    startsAt: "2026-09-25T09:00:00Z",
    endsAt: "2026-09-25T10:00:00Z",
    resourceId: "laser-a",
    employeeId: "employee-a",
  },
  {
    id: "demo-b",
    branchId: "b",
    title: "Клиент Б",
    startsAt: "2026-09-25T09:30:00Z",
    endsAt: "2026-09-25T10:30:00Z",
    resourceId: "laser-b",
    employeeId: "employee-b",
  },
  {
    id: "demo-c",
    branchId: "c",
    title: "Клиент В",
    startsAt: "2026-09-25T11:00:00Z",
    endsAt: "2026-09-25T12:00:00Z",
  },
];

const meta = {
  title: "Журнал/Все филиалы",
  component: BranchCalendar,
  decorators: [
    (Story) => (
      <main className="story-container">
        <h1 className="sr-only">Журнал доступных филиалов</h1>
        <Story />
      </main>
    ),
  ],
  args: {
    date: "2026-09-25",
    view: "day",
    timeZone: "UTC",
    branches: [
      { id: "a", name: "Ворошиловский" },
      { id: "b", name: "Красноармейский" },
      { id: "c", name: "Дзержинский" },
      { id: "d", name: "Кировский" },
    ],
    resources: [
      { id: "laser-a", branchId: "a", name: "Лазер" },
      { id: "laser-b", branchId: "b", name: "Лазер" },
    ],
    employees: [
      { id: "employee-a", branchId: "a", name: "Мастер А" },
      { id: "employee-b", branchId: "b", name: "Мастер Б" },
    ],
    appointments,
    onSlotClick: fn(),
    onAppointmentClick: fn(),
  },
} satisfies Meta<typeof BranchCalendar>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Day: Story = {};
export const Week: Story = { args: { view: "week" } };
export const List: Story = { args: { view: "list" } };
