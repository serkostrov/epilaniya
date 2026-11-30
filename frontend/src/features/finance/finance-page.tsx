"use client";

import { useId, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useSWRConfig } from "swr";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RecordList } from "@/features/records/record-list";
import { CommandDialog } from "@/features/commands/command-dialog";
import { lists, type ListDefinition } from "@/features/records/catalog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { canReadFinanceOverview } from "./finance-access";
import { FinanceOperations } from "./finance-operations";
import { CashAccountsStatus } from "./cash-accounts-status";
import { DebtorsOverview } from "./debtors-overview";
import {
  FinanceOverview,
  DebtOverview,
  cashSummaryPath,
  financeSummaryPath,
} from "./finance-overview";
import { ManagementReport } from "./management-report";
import { FinanceReconciliation } from "./finance-reconciliation";

const definitions: ListDefinition[] = [
  lists.finance,
  {
    module: "sales",
    title: "Финансы",
    description: "Проведённые продажи и история продуктов",
    columns: ["number", "client_id", "sold_at", "total_minor", "state"],
    branchField: "branch_id",
    dateField: "sold_at",
    statusField: "state",
    primaryAction: "WF-08",
    actions: ["WF-11"],
  },
  { ...lists.debts, title: "Финансы", description: "" },
  {
    module: "expenses",
    title: "Финансы",
    description: "Затраты по статьям и периодам",
    columns: [
      "category_id",
      "employee_id",
      "payroll_period_id",
      "amount_minor",
      "incurred_at",
      "state",
    ],
    branchField: "branch_id",
    dateField: "incurred_at",
    primaryAction: "WF-30",
  },
  {
    module: "accounting_entries",
    title: "Финансы",
    description: "Начисленная выручка и управленческие расходы",
    columns: [
      "recognized_at",
      "kind",
      "branch_id",
      "amount_minor",
      "source_entity",
    ],
    branchField: "branch_id",
    actions: ["WF-31"],
  },
];
const labels: Record<string, string> = {
  overview: "Обзор",
  money_movements: "Движение денег",
  sales: "Продажи",
  receivables: "Долги",
  expenses: "Расходы",
  cash_accounts_status: "Кассы и счета",
  accounting_entries: "Управленческий отчёт",
};

export function FinancePage() {
  const { schema } = useWorkspace();
  return canReadFinanceOverview(schema.actor) ? (
    <OwnerFinancePage />
  ) : (
    <FinanceOperations />
  );
}

function OwnerFinancePage() {
  const id = useId();
  const params = useSearchParams();
  const { mutate } = useSWRConfig();
  const { identity, networkId, branchId, schema } = useWorkspace();
  const selectionScope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const [accountingCommandOpen, setAccountingCommandOpen] = useState(false);
  const [selection, setSelection] = useState({ scope: "", id: "" });
  const selectedRunId = selection.scope === selectionScope ? selection.id : "";
  const readable = (module: string) =>
    schema.modules.some((m) => m.handle === module) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(module));
  const variants = definitions.filter((definition) =>
    readable(definition.module),
  );
  const options = [
    "money_movements",
    "sales",
    "receivables",
    "expenses",
    "cash_accounts_status",
    "accounting_entries",
    "overview",
  ].filter(
    (value) =>
      value === "overview" ||
      (value === "cash_accounts_status"
        ? readable("cash_accounts")
        : variants.some((v) => v.module === value)),
  );
  const requested = params.get("tab");
  const active =
    requested === "reconciliation"
      ? requested
      : options.includes(requested ?? "")
        ? requested!
        : options[0];
  const setTab = (value: string) =>
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${new URLSearchParams({ tab: value })}`,
    );
  const invalidate = () => {
    void mutate(financeSummaryPath(networkId, branchId));
    void mutate(cashSummaryPath(networkId, branchId));
    void mutate(
      (key) =>
        Array.isArray(key) &&
        (key[0] === "finance-cash-summary" ||
          key[0] === "finance-accounting" ||
          key[0] === "finance-summary"),
    );
    void mutate(
      (key) =>
        typeof key === "string" && key.startsWith("/v1/finance/debtors?"),
    );
  };
  const tabs = (
    <div className="flex flex-wrap items-center gap-2">
      <Tabs value={active} onValueChange={setTab}>
        <TabsList className="max-w-full overflow-x-auto">
          {options.map((value) => (
            <TabsTrigger
              key={value}
              value={value}
              id={`${id}-${value}`}
              aria-controls={value === active ? `${id}-panel` : undefined}
            >
              {labels[value]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <Button
        id={`${id}-reconciliation`}
        type="button"
        variant="outline"
        onClick={() => setTab("reconciliation")}
      >
        Сверки
      </Button>
    </div>
  );
  const definition = variants.find((v) => v.module === active);
  if (definition && active === "accounting_entries") {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <PageHeader title="Финансы">
          {schema.permissions.actions.includes("WF-31") ? (
            <Button variant="outline" onClick={() => setAccountingCommandOpen(true)}>
              Рассчитать учёт
            </Button>
          ) : null}
        </PageHeader>
        {tabs}
        <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${active}`}>
          <ManagementReport
            selected={selectedRunId}
            onSelect={(id) => setSelection({ scope: selectionScope, id })}
            renderEntries={(runId) => (
              <RecordList
                key={`${selectionScope}:${runId}`}
                definition={{ ...definition, actions: [] }}
                fixedFilters={{ "filter.calculation_run_id": runId }}
                hideTitle
                onActionSuccess={invalidate}
              />
            )}
          />
        </div>
        {accountingCommandOpen ? (
          <CommandDialog code="WF-31" open onOpenChange={setAccountingCommandOpen} onSuccess={invalidate} />
        ) : null}
      </div>
    );
  }
  if (definition)
    return (
      <RecordList
        key={`${networkId}:${branchId}:${definition.module}`}
        definition={definition}
        onActionSuccess={invalidate}
        tabPanel={{ id: `${id}-panel`, labelledBy: `${id}-${active}` }}
      >
        {tabs}
        {active === "receivables" ? (
          <div className="flex flex-col gap-4">
            <DebtOverview />
            <DebtorsOverview key={`${networkId}:${branchId}`} />
          </div>
        ) : null}
      </RecordList>
    );
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Финансы" />
      {tabs}
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${active}`}
        className="flex flex-col gap-5"
      >
        {active === "overview" ? (
          <FinanceOverview />
        ) : active === "cash_accounts_status" ? (
          <CashAccountsStatus />
        ) : active === "reconciliation" ? (
          <FinanceReconciliation />
        ) : null}
      </div>
    </div>
  );
}
