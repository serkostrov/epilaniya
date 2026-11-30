"use client";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import {
  payrollGroups,
  type PayrollLeaf,
  type PayrollGroup,
} from "./payroll-workspace-model";

export function PayrollTabBar({
  leaves,
  active,
  setTab,
  children,
}: {
  leaves: PayrollLeaf[];
  active: PayrollLeaf;
  setTab: (tab: string) => void;
  children: React.ReactNode;
}) {
  const groups = payrollGroups.filter((group) =>
    leaves.some((leaf) => leaf.group === group.id),
  );
  const secondary = leaves.filter(
    (leaf) => leaf.group === active.group && leaf.kind !== "analytics",
  );
  const selectGroup = (group: string) => {
    const candidates = leaves.filter(
      (leaf) => leaf.group === group && leaf.kind !== "analytics",
    );
    const preferred =
      group === "calculation"
        ? candidates.find((leaf) => leaf.id === "period")
        : undefined;
    const next =
      preferred ?? candidates[0] ?? leaves.find((leaf) => leaf.group === group);
    if (next) setTab(next.id);
  };
  return (
    <Tabs value={active.group} onValueChange={selectGroup} className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList
          aria-label="Разделы зарплаты"
          className="h-auto flex-wrap overflow-visible"
        >
          {groups.map((group) => (
            <TabsTrigger key={group.id} value={group.id}>
              {group.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {leaves.some((leaf) => leaf.id === "analytics") ? (
          <Button
            variant="outline"
            size="sm"
            aria-current={active.id === "analytics" ? "page" : undefined}
            onClick={() => setTab("analytics")}
          >
            Отчёт по сотрудникам
          </Button>
        ) : null}
      </div>
      {groups.map((group) => (
        <TabsContent key={group.id} value={group.id} className="pt-3">
          {active.group === group.id ? (
            secondary.length > 1 && active.kind !== "analytics" ? (
              <Tabs value={active.id} onValueChange={setTab}>
                <TabsList
                  aria-label={
                    group.id === "settings"
                      ? "Настройки мотивации"
                      : "Виды расчёта"
                  }
                  className="h-auto flex-wrap overflow-visible"
                >
                  {secondary.map((leaf) => (
                    <TabsTrigger key={leaf.id} value={leaf.id}>
                      {leaf.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {secondary.map((leaf) => (
                  <TabsContent key={leaf.id} value={leaf.id} className="pt-3">
                    {leaf.id === active.id ? children : null}
                  </TabsContent>
                ))}
              </Tabs>
            ) : (
              children
            )
          ) : null}
        </TabsContent>
      ))}
    </Tabs>
  );
}
