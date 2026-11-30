import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { EmployeeScheduleWeek } from "./employee-schedule-week";
import { scheduleWeek } from "./employee-schedule-model";
const context = {
  userId: "1",
  networkId: "2",
  branchId: "3",
  employeeId: "4",
  timeZone: "Europe/Moscow",
};
const meta = {
  title: "Сотрудники/Неделя расписания",
  component: EmployeeScheduleWeek,
  args: {
    context,
    days: scheduleWeek("2026-09-30", context.timeZone).days,
    intervals: [
      {
        recordID: "5",
        module: "work_intervals",
        revision: 1,
        network_id: "2",
        branch_id: "3",
        employee_id: "4",
        kind: "work",
        starts_at: "2026-09-30T06:00:00Z",
        ends_at: "2026-09-30T17:00:00Z",
      },
      {
        recordID: "6",
        module: "work_intervals",
        revision: 1,
        network_id: "2",
        branch_id: "3",
        employee_id: "4",
        kind: "break",
        starts_at: "2026-09-30T10:00:00Z",
        ends_at: "2026-09-30T10:30:00Z",
      },
    ],
    selectedDays: [],
    canEdit: true,
    onSelectedDaysChange: fn(),
    onNavigate: fn(),
    onToday: fn(),
    onAdd: fn(),
    onEdit: fn(),
  },
} satisfies Meta<typeof EmployeeScheduleWeek>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Week: Story = {
  render: (args) => {
    const [selectedDays, onSelectedDaysChange] = useState<string[]>([]);
    return (
      <EmployeeScheduleWeek
        {...args}
        selectedDays={selectedDays}
        onSelectedDaysChange={onSelectedDaysChange}
      />
    );
  },
};
export const ReadOnly: Story = { args: { canEdit: false } };
export const EmptyWeek: Story = { args: { intervals: [] } };
