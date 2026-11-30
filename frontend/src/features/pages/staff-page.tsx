"use client";

import { useSearchParams } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RecordList } from "@/features/records/record-list";
import { lists } from "@/features/records/catalog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { EmployeeScheduleWorkspace } from "@/features/calendar/employee-schedule-workspace";

export function StaffPage() {
  const params = useSearchParams();
  const workspace = useWorkspace();
  const tab = params.get("tab") === "schedule" ? "schedule" : "employees";
  const setTab = (value: string) => {
    const next = new URLSearchParams(params.toString());
    next.set("tab", value);
    window.history.replaceState(null, "", `/employees?${next}`);
  };
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Сотрудники и расписание">
          <TabsTrigger value="employees">Сотрудники</TabsTrigger>
          <TabsTrigger value="schedule">Расписание</TabsTrigger>
        </TabsList>
        <TabsContent value="employees">
          <RecordList
            key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}`}
            definition={lists.employees}
            hideTitle
          />
        </TabsContent>
        <TabsContent value="schedule">
          <EmployeeScheduleWorkspace />
        </TabsContent>
      </Tabs>
    </div>
  );
}
