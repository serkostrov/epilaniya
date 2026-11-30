/// <reference types="vite/client" />
import { lazy, Suspense, useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { WorkspaceProvider } from "@/features/workspace/workspace-provider";
import { ClientPage } from "@/features/pages/client-page";
import { VisitPayment } from "./capture-source/visit-payment";
import { EmployeeScheduleWeek } from "./capture-source/employee-schedule-week";
import { EmployeeScheduleDialog } from "./capture-source/employee-schedule-dialog";
import { captureVisit, captureModules } from "./capture-api.mjs";
import type { ModuleDefinition } from "@/lib/types";

const sources = import.meta.glob("../visits/visit-detail.tsx");
const VisitDetail = sources["../visits/visit-detail.tsx"]
  ? lazy(async () => ({
      default: (
        (await sources["../visits/visit-detail.tsx"]()) as {
          VisitDetail: React.ComponentType<any>;
        }
      ).VisitDetail,
    }))
  : null;
const context = {
  userId: "901",
  networkId: "100",
  branchId: "102",
  employeeId: "103",
  timeZone: "Europe/Moscow",
};
const days = [
  "2026-09-28",
  "2026-09-29",
  "2026-09-30",
  "2026-10-01",
  "2026-10-02",
  "2026-10-03",
  "2026-10-04",
];
const intervals = [
  {
    recordID: "1001",
    module: "work_intervals",
    revision: 1,
    network_id: "100",
    branch_id: "102",
    employee_id: "103",
    kind: "work",
    starts_at: "2026-09-30T06:00:00Z",
    ends_at: "2026-09-30T17:00:00Z",
  },
  {
    recordID: "1002",
    module: "work_intervals",
    revision: 1,
    network_id: "100",
    branch_id: "102",
    employee_id: "103",
    kind: "break",
    starts_at: "2026-09-30T10:00:00Z",
    ends_at: "2026-09-30T10:30:00Z",
  },
];
function ScheduleWeek() {
  const [selectedDays, onSelectedDaysChange] = useState<string[]>([
    "2026-09-30",
  ]);
  return (
    <div
      data-instruction-capture
      className="mx-auto flex max-w-6xl flex-col gap-6 bg-background p-6"
    >
      <h1 className="text-2xl font-semibold">Ольга Миронова · расписание</h1>
      <EmployeeScheduleWeek
        context={context}
        days={days}
        intervals={intervals}
        selectedDays={selectedDays}
        onSelectedDaysChange={onSelectedDaysChange}
        canEdit
        onNavigate={fn()}
        onToday={fn()}
        onAdd={fn()}
        onEdit={fn()}
      />
    </div>
  );
}
function WorkspaceCapture({ kind }: { kind: "payment" | "visit" | "client" }) {
  return (
    <WorkspaceProvider>
      <div
        data-instruction-capture
        className="mx-auto flex max-w-4xl flex-col gap-6 p-6"
      >
        {kind === "payment" ? (
          <>
            <h1 className="text-2xl font-semibold">Анна Соколова · запись</h1>
            <VisitPayment record={captureVisit} onSuccess={fn()} />
          </>
        ) : kind === "client" ? (
          <ClientPage id="101" />
        ) : VisitDetail ? (
          <Suspense fallback={<p>Загрузка…</p>}>
            <VisitDetail
              record={captureVisit}
              module={
                captureModules.find(
                  (module) => module.handle === "visits",
                ) as ModuleDefinition
              }
              onClose={fn()}
              onRefresh={fn()}
            />
          </Suspense>
        ) : (
          <p>Компонент записи отсутствует в baseline</p>
        )}
      </div>
    </WorkspaceProvider>
  );
}
const meta = {
  id: "instructions-integrated",
  title: "Инструкции/Новые компоненты",
  parameters: {
    layout: "fullscreen",
    nextjs: { appDirectory: true, navigation: { pathname: "/instructions" } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Payment: Story = {
  render: () => <WorkspaceCapture kind="payment" />,
};
export const Visit: Story = { render: () => <WorkspaceCapture kind="visit" /> };
export const Client: Story = {
  render: () => <WorkspaceCapture kind="client" />,
};
export const Schedule: Story = { render: () => <ScheduleWeek /> };
export const ScheduleForm: Story = {
  render: () => (
    <EmployeeScheduleDialog
      context={context}
      days={["2026-09-30"]}
      onClose={fn()}
      onSaved={fn()}
      onRefresh={fn()}
    />
  ),
};
