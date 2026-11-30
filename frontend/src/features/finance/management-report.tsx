"use client";
import useSWR from "swr";
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import { money } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  validateAccountingResponse,
  type AccountingResponse,
} from "./management-report-model";

export function ManagementReport({
  selected,
  onSelect,
  renderEntries,
}: {
  selected: string;
  onSelect: (id: string) => void;
  renderEntries: (runId: string) => ReactNode;
}) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const branchNames = new Map(
    branches.map((branch) => [branch.recordID, String(branch.name)]),
  );
  const runScopeLabel = (ids: string[] | null) =>
    ids === null
      ? "Вся сеть"
      : ids.map((id) => branchNames.get(id) ?? `Филиал ${id}`).join(", ");
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const query = new URLSearchParams({ networkId });
  if (branchId) query.set("branchId", branchId);
  if (selected) query.set("runId", selected);
  const path = `/v1/finance/accounting?${query}`;
  const result = useSWR(
    ["finance-accounting", scope, path],
    async ([, , url]: [string, string, string]) =>
      validateAccountingResponse(
        await api<AccountingResponse>(url),
        networkId,
        branchId,
        selected,
      ),
    { keepPreviousData: false },
  );
  const run = result.data?.runs.find((item) => item.recordID === selected);
  const report = result.data?.report;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Управленческий отчёт</CardTitle>
        <CardDescription>
          Выберите действующий расчёт. Выручка и расходы показаны с учётом
          сторно. Фильтры таблицы ниже меняют только детализацию; итоги
          относятся ко всему выбранному расчёту и указанному филиалу.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {result.error ? (
          <>
            <ErrorState
              error="Не удалось подтвердить отчёт. Проверьте доступность сервиса и повторите попытку."
              onRetry={() => void result.mutate()}
            />
            {selected ? (
              <button
                type="button"
                className="self-start text-sm underline"
                onClick={() => onSelect("")}
              >
                Выбрать другой расчёт
              </button>
            ) : null}
          </>
        ) : !result.data ? (
          <LoadingState label="Загружаем расчёты…" />
        ) : (
          <>
            <label
              className="flex flex-col gap-2 text-sm"
              htmlFor="accounting-run"
            >
              Расчёт
              <select
                id="accounting-run"
                className="rounded-md border bg-background p-2"
                value={selected}
                onChange={(event) => onSelect(event.target.value)}
              >
                <option value="">Выберите расчёт</option>
                {result.data.runs.map((item) => (
                  <option key={item.recordID} value={item.recordID}>
                    {item.period_from} — {item.period_to} · правило{" "}
                    {item.accountingPolicyId ?? "не указано"} ·{" "}
                    {runScopeLabel(item.branchIds)} · {item.recordID}
                  </option>
                ))}
              </select>
            </label>
            {run && report ? (
              <>
                <p className="text-sm text-muted-foreground">
                  Период: {run.period_from} — {run.period_to}. Правило:{" "}
                  {run.accountingPolicyId ?? "не указано"}. Расчёт:{" "}
                  {run.recordID}. Данные на {result.data.asOf}. Записей:{" "}
                  {report.entry_count}. Охват расчёта:{" "}
                  {runScopeLabel(run.branchIds)}.
                  {branchId
                    ? ` Показан филиал: ${branchNames.get(branchId) ?? branchId}.`
                    : ""}
                </p>
                <dl className="grid gap-3 sm:grid-cols-3">
                  {[
                    ["Выручка", report.revenue_minor],
                    ["Расходы", report.expenses_minor],
                    ["Результат", report.result_minor],
                  ].map(([label, value]) => (
                    <div key={label} className="border-b pb-2">
                      <dt className="text-sm text-muted-foreground">{label}</dt>
                      <dd className="font-medium tabular-nums">
                        {money(value)}
                      </dd>
                    </div>
                  ))}
                </dl>
                {renderEntries(run.recordID)}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                Выберите расчёт для просмотра итогов.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
