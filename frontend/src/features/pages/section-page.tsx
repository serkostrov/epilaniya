"use client";
import { useId } from "react";
import { useSearchParams } from "next/navigation";
import { useSWRConfig } from "swr";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordList } from "@/features/records/record-list";
import { lists, type ListDefinition } from "@/features/records/catalog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { LeadsPage } from "@/features/leads/leads-page";
import { TasksPage } from "@/features/tasks/tasks-page";
import { FinancePage } from "@/features/finance/finance-page";
import { DebtorsOverview } from "@/features/finance/debtors-overview";
import {
  DebtOverview,
  cashSummaryPath,
  financeSummaryPath,
} from "@/features/finance/finance-overview";

const subLists: Record<string, ListDefinition[]> = {
  sales: [
    lists.sales,
    {
      module: "sales",
      title: "Продажи",
      description: "Проведённые продажи и история продуктов",
      columns: ["number", "client_id", "sold_at", "total_minor", "state"],
      branchField: "branch_id",
      dateField: "sold_at",
      statusField: "state",
      primaryAction: "WF-08",
      actions: ["WF-11"],
    },
  ],
  channels: [
    lists.channels,
    {
      module: "source_aliases",
      title: "Каналы",
      description: "Как внешние источники сопоставлены со справочником",
      columns: ["source_system", "raw_key", "channel_id", "active"],
      primaryAction: "WF-16",
    },
    {
      module: "calculation_runs",
      title: "Каналы",
      description: "Сохранённые расчёты аналитики и их исходные параметры",
      columns: ["kind", "period_from", "period_to", "state", "finished_at"],
      actions: ["WF-32", "WF-33"],
    },
  ],
};
const tabNames: Record<string, string> = {
  leads: "Сделки",
  sales: "Продажи",
  money_movements: "Движение денег",
  receivables: "Долги",
  expenses: "Расходы",
  accounting_entries: "Управленческий учёт",
  payroll_lines: "Начисления",
  payroll_periods: "Зарплатные периоды",
  analytics: "Аналитика",
  payroll_overview: "Зарплата",
  cash_accounts_status: "Кассы и счета",
  reconciliation: "Сверки",
  channels: "Источники",
  source_aliases: "Сопоставления",
  calculation_runs: "Расчёты",
};
export function SectionPage({ section }: { section: string }) {
  if (section === "finance") return <FinancePage />;
  if (section === "sales") return <LeadsPage />;
  if (section === "hints") return <TasksPage />;
  return <RegistrySectionPage section={section} />;
}

function RegistrySectionPage({ section }: { section: string }) {
  const tabsId = useId();
  const { mutate } = useSWRConfig();
  const { networkId, branchId, schema } = useWorkspace();
  const variants = (subLists[section] ?? [lists[section]])
    .filter(Boolean)
    .filter(
      (v) =>
        !schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(v.module),
    );
  const params = useSearchParams();
  const tab = params.get("tab");
  const setTab = (value: string) => {
    // Each tab has its own field set: start its list on the first page.
    const next = new URLSearchParams({ tab: value });
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${next}`,
    );
  };
  const definition =
    variants.find((v) => v.module === tab) ?? variants[0] ?? lists[section];
  const activeTab = definition.module;
  const tabOptions = variants.map((variant) => variant.module);
  const tabBar =
    tabOptions.length > 1 ? (
      <Tabs value={activeTab} onValueChange={setTab}>
        <TabsList className="max-w-full overflow-x-auto">
          {tabOptions.map((value) => (
            <TabsTrigger
              key={value}
              value={value}
              id={`${tabsId}-${value}`}
              aria-controls={
                value === activeTab ? `${tabsId}-panel` : undefined
              }
            >
              {tabNames[value] ??
                variants.find((v) => v.module === value)?.title}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
    ) : null;
  return (
    <RecordList
      key={`${networkId}:${branchId}:${definition.module}`}
      definition={definition}
      onActionSuccess={
        section === "debts"
          ? () => {
              void mutate(financeSummaryPath(networkId, branchId));
              void mutate(
                (key) => Array.isArray(key) && key[0] === "finance-summary",
              );
              void mutate(cashSummaryPath(networkId, branchId));
              void mutate(
                (key) =>
                  typeof key === "string" &&
                  key.startsWith("/v1/finance/debtors?"),
              );
            }
          : undefined
      }
      tabPanel={
        variants.length > 1
          ? {
              id: `${tabsId}-panel`,
              labelledBy: `${tabsId}-${definition.module}`,
            }
          : undefined
      }
    >
      {tabBar}
      {section === "debts" ? (
        <div className="flex flex-col gap-4">
          <DebtOverview />
          <DebtorsOverview key={`${networkId}:${branchId}`} />
        </div>
      ) : null}
      {section === "booking" ? (
        <Alert>
          <AlertDescription>
            Здесь настраиваются параметры ссылок. Публичная форма записи
            подключается отдельно; адрес появится после её настройки.
          </AlertDescription>
        </Alert>
      ) : null}
    </RecordList>
  );
}
