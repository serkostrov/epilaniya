import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import {
  WorkspaceContext,
  WorkspaceProvider,
  type Workspace,
} from "@/features/workspace/workspace-provider";
import { payrollTabs } from "./payroll-catalog";
import { PayrollAssignments } from "./payroll-assignments";
import { PayrollRecords } from "./payroll-records";
const tab = payrollTabs.find((item) => item.id === "assignments")!;
const meta = {
  id: "synthetic-payroll-assignment",
  title: "Тестовые данные/Назначение схемы",
  parameters: {
    layout: "fullscreen",
    nextjs: { appDirectory: true, navigation: { pathname: "/payroll" } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Before: Story = {
  render: () => (
    <WorkspaceProvider>
      <div className="p-6">
        <h1 className="mb-4 text-2xl">Назначения сотрудникам</h1>
        <PayrollRecords tab={tab} />
      </div>
    </WorkspaceProvider>
  ),
};
export const After: Story = {
  render: () => (
    <WorkspaceProvider>
      <div className="p-6">
        <h1 className="mb-4 text-2xl">Назначения сотрудникам</h1>
        <PayrollAssignments tab={tab} employeeId="103" />
      </div>
    </WorkspaceProvider>
  ),
};

function Controlled() {
  const [state, setState] = useState(
    () =>
      (
        window as unknown as {
          syntheticWorkspace: { workspace: Workspace; employeeId: string };
        }
      ).syntheticWorkspace,
  );
  useEffect(() => {
    const listener = (event: Event) =>
      setState((event as CustomEvent<typeof state>).detail);
    window.addEventListener("synthetic-workspace", listener);
    return () => window.removeEventListener("synthetic-workspace", listener);
  }, []);
  const { workspace, employeeId } = state;
  const context = JSON.stringify([
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
  ]);
  return (
    <WorkspaceContext value={workspace}>
      <PayrollAssignments
        key={JSON.stringify([
          context,
          employeeId,
          workspace.schema.actor,
          workspace.schema.permissions,
        ])}
        tab={tab}
        employeeId={employeeId}
      />
    </WorkspaceContext>
  );
}
export const ControlledContext: Story = { render: () => <Controlled /> };
