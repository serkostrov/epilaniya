"use client";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/async-state";
import { RecordList } from "@/features/records/record-list";
import { FinanceAnalytics } from "@/features/finance/finance-analytics";
import { payrollTabs, payrollTechnicalLists } from "./payroll-catalog";
import { payrollTabSearch, payrollEmployeeInContext } from "./payroll-model";
import {
  availablePayrollLeaves,
  type PayrollLeaf,
} from "./payroll-workspace-model";
import { PayrollOverviewPanel } from "./payroll-overview";
import { PayrollAssignments } from "./payroll-assignments";
import { PayrollSchemes } from "./payroll-schemes";
import { PayrollTabBar } from "./payroll-tab-bar";
import { PayrollConfigRecords } from "./payroll-config-editor";
import { PayrollAttendance } from "./payroll-attendance";
import { PayrollAdjustments } from "./payroll-adjustments";
import { PayrollYclientsReport } from "./payroll-yclients-report";

function PayrollLeafPanel({
  leaf,
  employeeId,
}: {
  leaf: PayrollLeaf;
  employeeId: string;
}) {
  switch (leaf.kind) {
    case "overview":
      return <PayrollOverviewPanel view={leaf.view} employeeId={employeeId} />;
    case "yclients":
      return <PayrollYclientsReport employeeId={employeeId} />;
    case "technical":
      return (
        <RecordList definition={payrollTechnicalLists[leaf.id]} hideTitle />
      );
    case "analytics":
      return <FinanceAnalytics />;
    case "attendance":
      return (
        <PayrollAttendance
          tab={payrollTabs.find((tab) => tab.id === "attendance")!}
          employeeId={employeeId}
        />
      );
    case "adjustments":
      return (
        <PayrollAdjustments
          tab={payrollTabs.find((tab) => tab.id === "adjustments")!}
        />
      );
    case "schemes":
      return (
        <PayrollSchemes
          tab={payrollTabs.find((tab) => tab.id === "schemes")!}
        />
      );
    case "assignments":
      return (
        <PayrollAssignments
          tab={payrollTabs.find((tab) => tab.id === "assignments")!}
          employeeId={employeeId}
        />
      );
    case "config":
      return (
        <PayrollConfigRecords
          tab={leaf.id === "rules" ? payrollTabs[3] : payrollTabs[4]}
        />
      );
  }
}
export function PayrollPage() {
  const { schema, identity, networkId, branchId } = useWorkspace();
  const params = useSearchParams();
  const context = JSON.stringify([identity.userId, networkId, branchId]);
  const previousContext = useRef(context);
  const employeeId = payrollEmployeeInContext(
    new URLSearchParams(params.toString()),
    context,
    previousContext.current !== context,
  );
  useEffect(() => {
    if (previousContext.current === context) return;
    previousContext.current = context;
    const next = new URLSearchParams(window.location.search);
    for (const key of ["employee", "employeeContext", "offset"])
      next.delete(key);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${next}`,
    );
  }, [context]);
  const leaves = availablePayrollLeaves(schema);
  const active =
    leaves.find((leaf) => leaf.id === params.get("tab")) ??
    leaves.find((leaf) => leaf.id === "settlements") ??
    leaves[0];
  const setTab = (tab: string) => {
    const next = payrollTabSearch(
      new URLSearchParams(window.location.search),
      tab,
    );
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${next}`,
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader title="Расчёт зарплат" />
      {active ? (
        <PayrollTabBar leaves={leaves} active={active} setTab={setTab}>
          <PayrollLeafPanel
            key={JSON.stringify([
              context,
              active.id,
              employeeId,
              schema.actor,
              schema.permissions,
            ])}
            leaf={active}
            employeeId={employeeId}
          />
        </PayrollTabBar>
      ) : (
        <EmptyState title="Расчёт зарплат недоступен" description="" />
      )}
    </div>
  );
}
