"use client";

import {
  CalendarBoard,
  type CalendarAppointment,
  type CalendarBoardProps,
  type CalendarResource,
  type CalendarEmployee,
  type CalendarSlot,
} from "./calendar-board";

export type CalendarBranch = { id: string; name: string };
export type BranchAppointment = CalendarAppointment & { branchId: string };
export type BranchResource = CalendarResource & { branchId: string };
export type BranchEmployee = CalendarEmployee & { branchId: string };

export function groupCalendarByBranch(
  branches: CalendarBranch[],
  resources: BranchResource[],
  employees: BranchEmployee[],
  appointments: BranchAppointment[],
) {
  const groups = branches.map((branch) => ({
    branch,
    resources: [] as BranchResource[],
    employees: [] as BranchEmployee[],
    appointments: [] as BranchAppointment[],
  }));
  const byId = new Map(groups.map((group) => [group.branch.id, group]));
  for (const resource of resources)
    byId.get(resource.branchId)?.resources.push(resource);
  for (const employee of employees)
    byId.get(employee.branchId)?.employees.push(employee);
  for (const appointment of appointments)
    byId.get(appointment.branchId)?.appointments.push(appointment);
  return groups;
}

type BranchCalendarProps = Omit<
  CalendarBoardProps,
  "resources" | "employees" | "appointments" | "onSlotClick"
> & {
  branches: CalendarBranch[];
  resources: BranchResource[];
  employees: BranchEmployee[];
  appointments: BranchAppointment[];
  onSlotClick?: (branchId: string, slot: CalendarSlot) => void;
};

/** Keep each accessible branch's employee columns and visits in its own board. */
export function BranchCalendar({
  branches,
  resources,
  employees,
  appointments,
  onSlotClick,
  ...boardProps
}: BranchCalendarProps) {
  const groups = groupCalendarByBranch(
    branches,
    resources,
    employees,
    appointments,
  );
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {groups.map(
        ({
          branch,
          resources: branchResources,
          employees: branchEmployees,
          appointments: branchAppointments,
        }) => (
          <section
            key={branch.id}
            className="flex min-w-0 flex-col gap-2"
            aria-label={`Расписание филиала ${branch.name}`}
          >
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1">
              <h2 className="text-base font-semibold">{branch.name}</h2>
              <span className="text-xs text-muted-foreground">
                Время: {boardProps.timeZone}
              </span>
            </div>
            <CalendarBoard
              {...boardProps}
              resources={branchResources}
              employees={branchEmployees}
              appointments={branchAppointments}
              onSlotClick={
                onSlotClick ? (slot) => onSlotClick(branch.id, slot) : undefined
              }
            />
          </section>
        ),
      )}
    </div>
  );
}
