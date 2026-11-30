"use client";

import { useCallback, useMemo } from "react";
import useSWRInfinite from "swr/infinite";
import useSWR from "swr";
import Link from "next/link";
import { money } from "@/lib/format";
import { canReadFinanceOverview } from "./finance-access";
import { cashSummaryPath } from "./finance-overview";
import { joinCashSummary, type CashSummary } from "./cash-status-model";
import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  validateCursorRecordPage,
  type CursorPageKey,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const PAGE_SIZE = 50;
const accountKinds: Record<string, string> = {
  cash: "Наличные",
  bank: "Расчётный счёт",
  acquiring: "Эквайринг",
};

function activeStatus(value: unknown) {
  if (value === true || value === "true" || value === 1 || value === "1")
    return { label: "Активна", variant: "success" as const };
  if (value === false || value === "false" || value === 0 || value === "0")
    return { label: "Отключена", variant: "secondary" as const };
  return { label: "Статус не подтверждён", variant: "outline" as const };
}

export function CashAccountsStatus() {
  const { identity, networkId, branchId, branches, schema } = useWorkspace();
  const module = schema.modules.find((item) => item.handle === "cash_accounts");
  const canRead = Boolean(
    module &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("cash_accounts")),
  );
  const basePath = recordPath("cash_accounts", networkId, {
    pagination: "cursor",
    limit: PAGE_SIZE,
    sort: "name",
    ...(branchId ? { "filter.branch_id": branchId } : {}),
  });
  const scope = JSON.stringify({
    userId: identity.userId,
    networkId,
    branchId,
    actor: schema.actor,
    readableModules: schema.permissions.readableModules,
    path: basePath,
  });
  const getPageKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead ? cursorRecordPageKey(scope, basePath, index, previous) : null,
    [canRead, scope, basePath],
  );
  const result = useSWRInfinite<ScopedCursorPage>(
    getPageKey,
    async ([, pageScope, path]: CursorPageKey) => ({
      ...validateCursorRecordPage(await api<CursorRecordPage>(path), PAGE_SIZE),
      scope: pageScope,
    }),
    {
      persistSize: false,
      revalidateAll: true,
      revalidateFirstPage: true,
      keepPreviousData: false,
    },
  );
  const cash = useSWR<CashSummary>(
    canRead && canReadFinanceOverview(schema.actor)
      ? ["finance-cash-summary", scope, cashSummaryPath(networkId, branchId)]
      : null,
    ([, , path]: [string, string, string]) => api<CashSummary>(path),
    { keepPreviousData: false },
  );
  const { records, hasMore, unstable } = useMemo(
    () => collectCursorRecords(result.data, scope),
    [result.data, scope],
  );
  const branchNames = useMemo(
    () =>
      new Map(
        branches.map((branch) => [
          branch.recordID,
          String(branch.name ?? "Филиал без названия"),
        ]),
      ),
    [branches],
  );
  const kindOptions = module?.fields.find(
    (field) => field.name === "kind",
  )?.options;
  const outOfScope = records.some((account) => {
    const accountBranch = String(account.branch_id ?? "");
    return (
      !branchNames.has(accountBranch) ||
      Boolean(branchId && accountBranch !== branchId)
    );
  });
  let balances: ReturnType<typeof joinCashSummary> | null = null;
  let balanceError: string | null = null;
  if (cash.data && result.data && !result.error && !unstable && !outOfScope) {
    try {
      balances = joinCashSummary(
        cash.data,
        records,
        networkId,
        branchId,
        new Set(branchNames.keys()),
        !hasMore,
      );
    } catch (error) {
      balanceError =
        error instanceof Error ? error.message : "Остатки не подтверждены.";
    }
  }
  const loadingMore =
    result.isValidating || (result.data?.length ?? 0) < result.size;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Кассы и счета</CardTitle>
        <CardDescription>
          Настроенные кассы и счета сети и остатки на текущий момент.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {canRead &&
        schema.permissions.editableModules.includes("cash_accounts") ? (
          <Link
            href="/settings/cash_accounts"
            className="self-start text-sm underline"
          >
            Настроить кассы и счета
          </Link>
        ) : null}
        {!canRead ? (
          <EmptyState
            title="Раздел недоступен"
            description="У вашей учётной записи нет доступа к кассам и счетам."
          />
        ) : result.error ||
          cash.error ||
          balanceError ||
          unstable ||
          outOfScope ? (
          <ErrorState
            error={
              balanceError ??
              (cash.error
                ? "Не удалось загрузить остатки касс."
                : unstable
                  ? "Список изменился во время загрузки. Обновите его, чтобы увидеть все записи."
                  : outOfScope
                    ? "Не удалось подтвердить филиал одной из касс. Обновите список."
                    : result.error instanceof Error
                      ? result.error.message
                      : "Не удалось прочитать список касс и счетов.")
            }
            onRetry={() => {
              void result.mutate();
              void cash.mutate();
            }}
          />
        ) : !result.data || !cash.data || !balances ? (
          <LoadingState label="Загружаем кассы и счета…" />
        ) : records.length === 0 ? (
          <EmptyState
            title="Кассы и счета не найдены"
            description="Для выбранного филиала нет доступных касс и счетов."
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-4">
              <strong>Общий остаток: {money(cash.data.total_minor)}</strong>
              <Link
                href="/finance?tab=money_movements"
                className="text-sm underline"
              >
                Движение денег
              </Link>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Название</TableHead>
                  <TableHead scope="col">Тип</TableHead>
                  <TableHead scope="col">Филиал</TableHead>
                  <TableHead scope="col">Статус</TableHead>
                  <TableHead scope="col">Остаток</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {records.map((account: RecordData) => {
                  const kind = String(account.kind ?? "");
                  const status = activeStatus(account.active);
                  return (
                    <TableRow key={account.recordID}>
                      <TableCell className="min-w-40 font-medium whitespace-normal">
                        {String(account.name || account.code || "Без названия")}
                      </TableCell>
                      <TableCell>
                        {kindOptions?.[kind] ??
                          accountKinds[kind] ??
                          "Не указан"}
                      </TableCell>
                      <TableCell>
                        {branchNames.get(String(account.branch_id))}
                      </TableCell>
                      <TableCell>
                        <Badge variant={status.variant}>{status.label}</Badge>
                      </TableCell>
                      <TableCell className="min-w-48 whitespace-normal text-muted-foreground">
                        {money(balances.get(account.recordID)?.balance_minor)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {hasMore ? (
              <div className="flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  disabled={loadingMore}
                  onClick={() => void result.setSize((size) => size + 1)}
                >
                  {loadingMore ? "Загружаем…" : "Показать ещё"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
