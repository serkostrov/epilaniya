"use client";

import useSWR from "swr";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState } from "@/components/shared/async-state";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { fetcher } from "@/lib/api";
import { money } from "@/lib/format";
import { canReadFinanceOverview } from "./finance-access";
import { CashAccountsStatus } from "./cash-accounts-status";

type FinanceSummary = {
  sold_minor: string;
  allocated_minor: string;
  outstanding_minor: string;
  overdue_minor: string;
  certificate_covered_minor?: string;
  bonus_covered_minor?: string;
};
export function financeSummaryPath(networkId: string, branchId: string) {
  const params = new URLSearchParams({ networkId });
  if (branchId) params.set("branchId", branchId);
  return `/v1/finance/summary?${params}`;
}

export function cashSummaryPath(networkId: string, branchId: string) {
  const params = new URLSearchParams({ networkId });
  if (branchId) params.set("branchId", branchId);
  return `/v1/finance/cash?${params}`;
}

export function DebtOverview() {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead =
    canReadFinanceOverview(schema.actor) &&
    schema.modules.some((module) => module.handle === "receivables") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("receivables"));
  const summary = useSWR<FinanceSummary>(
    canRead
      ? [
          "finance-summary",
          JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            schema.actor,
            schema.permissions.readableModules,
          ]),
          financeSummaryPath(networkId, branchId),
        ]
      : null,
    ([, , path]: [string, string, string]) => fetcher<FinanceSummary>(path),
  );
  if (!canRead) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Обязательства клиентов на текущий момент</CardTitle>
      </CardHeader>
      <CardContent>
        {summary.error ? (
          <ErrorState
            error={summary.error.message}
            onRetry={() => void summary.mutate()}
          />
        ) : (
          <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {[
              ["Продано", "sold_minor"],
              ["Погашено по продажам", "allocated_minor"],
              ["Осталось оплатить", "outstanding_minor"],
              ["Просрочено", "overdue_minor"],
              ["Погашено сертификатами", "certificate_covered_minor"],
              ["Погашено бонусами", "bonus_covered_minor"],
            ].map(([label, field]) => (
              <div
                key={field}
                className="flex min-w-0 justify-between gap-4 border-b pb-2 text-sm"
              >
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-medium tabular-nums">
                  {money(summary.data?.[field as keyof FinanceSummary])}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

export function FinanceOverview() {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        Текущие итоги на момент загрузки; даты фильтров реестров на них не
        влияют.
      </p>
      <DebtOverview />
      <CashAccountsStatus />
    </div>
  );
}
