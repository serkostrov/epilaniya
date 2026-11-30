"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Pagination } from "@/components/shared/pagination";
import { ReconciliationResult } from "@/features/commands/command-result";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { fetcher, recordPath } from "@/lib/api";
import { dateLabel } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { reconciliationSummary, runScope } from "./reconciliation-model";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

type ReconciliationRun = RecordData & {
  kind?: unknown;
  state?: unknown;
  period_from?: unknown;
  period_to?: unknown;
  finished_at?: unknown;
  scope_json?: unknown;
  result_summary_json?: unknown;
};

export function FinanceReconciliation() {
  const { networkId, branchId, branches, schema, timeZone } = useWorkspace();
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const scopeRef = useRef(`${networkId}:${branchId}`);
  const [dialogOpen, setDialogOpen] = useState(false);
  useEffect(() => {
    const scope = `${networkId}:${branchId}`;
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    setDialogOpen(false);
    const next = new URLSearchParams(window.location.search);
    next.delete("run");
    next.delete("offset");
    router.replace(`${pathname}?${next}`, { scroll: false });
  }, [networkId, branchId, pathname, router]);
  const canRead =
    schema.modules.some((item) => item.handle === "calculation_runs") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("calculation_runs"));
  const canRun = schema.permissions.actions.includes("WF-28");
  const requestedOffset = Number(params.get("offset") ?? 0);
  const offset =
    Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? requestedOffset
      : 0;
  const runId = params.get("run") ?? "";
  const validRunId = /^\d{1,20}$/.test(runId);
  const runs = useSWR<RecordPage>(
    canRead
      ? recordPath("calculation_runs", networkId, {
          "filter.kind": "policy_preview",
          "filter.scope_json.purpose": "reconciliation",
          ...(branchId ? { "filter.scope_json.branchId": branchId } : {}),
          sort: "finished_at",
          direction: "desc",
          limit: 20,
          offset,
        })
      : null,
    fetcher,
  );
  const selected = useSWR<ReconciliationRun>(
    canRead && validRunId
      ? `/v1/records/calculation_runs/${encodeURIComponent(runId)}?networkId=${encodeURIComponent(networkId)}`
      : null,
    fetcher,
  );
  const url = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [name, value] of Object.entries(updates)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    return `${pathname}?${next}`;
  };
  const branchName = new Map(
    branches.map((branch) => [branch.recordID, String(branch.name)]),
  );
  const scopeLabel = (run: ReconciliationRun) => {
    const scope = runScope(run, "");
    if (scope.branches === null) return "Вся сеть";
    if (!scope.branches.length) return "Охват не указан";
    return scope.branches
      .map((id) => branchName.get(id) ?? `Филиал ${id}`)
      .join(", ");
  };
  const picked = selected.data;
  const pickedScope = picked ? runScope(picked, branchId) : null;
  const validSelection = Boolean(
    picked && pickedScope?.isReconciliation && pickedScope.includesBranch,
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-lg font-medium">Сверка учёта</h2>
        <div className="flex flex-wrap gap-2">
          {canRead ? (
            <Button asChild size="sm" variant="outline">
              <Link href="/channels?tab=reports">Аналитика источников</Link>
            </Button>
          ) : null}
          {canRun ? (
            <Button size="sm" onClick={() => setDialogOpen(true)}>
              <Play aria-hidden="true" data-icon="inline-start" />
              Запустить сверку
            </Button>
          ) : null}
        </div>
      </div>
      {!canRead ? (
        <p className="text-sm text-muted-foreground">
          Журнал сверок недоступен для вашей роли.
        </p>
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Сохранённые сверки</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {runs.error ? (
                <ErrorState
                  error={runs.error.message}
                  onRetry={() => void runs.mutate()}
                />
              ) : runs.isLoading ? (
                <LoadingState />
              ) : runs.data?.records.length ? (
                <div className="divide-y rounded-lg border">
                  {(runs.data.records as ReconciliationRun[]).map((run) => {
                    const count =
                      reconciliationSummary(run)?.issueCount ?? null;
                    return (
                      <Link
                        key={run.recordID}
                        href={url({ run: run.recordID })}
                        aria-current={
                          runId === run.recordID ? "true" : undefined
                        }
                        className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-3 py-2 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="flex min-w-0 flex-col gap-1">
                          <span className="font-medium tabular-nums">
                            {dateLabel(run.period_from)} —{" "}
                            {dateLabel(run.period_to)}
                          </span>
                          <span className="break-words text-xs text-muted-foreground">
                            {scopeLabel(run)} · № {run.recordID} · Готово{" "}
                            {dateLabel(run.finished_at, timeZone, true)}
                          </span>
                        </span>
                        <Badge
                          variant={
                            run.state !== "succeeded" || count === null
                              ? "danger"
                              : count === 0
                                ? "success"
                                : "warning"
                          }
                        >
                          {run.state === "succeeded"
                            ? count === null
                              ? "Итог недоступен"
                              : `Расхождений: ${count}`
                            : "Расчёт не завершён"}
                        </Badge>
                      </Link>
                    );
                  })}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Сверок пока нет.
                </p>
              )}
              {runs.data ? (
                <Pagination
                  total={runs.data.total}
                  offset={offset}
                  limit={20}
                  onChange={(next) =>
                    router.replace(url({ offset: String(next), run: null }), {
                      scroll: false,
                    })
                  }
                />
              ) : null}
            </CardContent>
          </Card>
          {runId ? (
            <Card>
              <CardHeader>
                <CardTitle>Сверка № {runId}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {!validRunId ? (
                  <ErrorState error="Некорректный номер расчёта." />
                ) : selected.error ? (
                  <ErrorState
                    error={selected.error.message}
                    onRetry={() => void selected.mutate()}
                  />
                ) : !picked ? (
                  <LoadingState />
                ) : !validSelection ? (
                  <ErrorState error="Расчёт не относится к выбранному филиалу или не является сверкой." />
                ) : (
                  <>
                    <p className="text-sm text-muted-foreground">
                      {scopeLabel(picked)} · {dateLabel(picked.period_from)} —{" "}
                      {dateLabel(picked.period_to)}
                    </p>
                    {picked.state === "succeeded" &&
                    reconciliationSummary(picked) ? (
                      <ReconciliationResult
                        key={`${networkId}:${branchId}:${runId}`}
                        report={reconciliationSummary(picked) ?? undefined}
                        runId={runId}
                        networkId={networkId}
                      />
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        Итог расчёта недоступен.
                      </p>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
      {dialogOpen ? (
        <CommandDialog
          code="WF-28"
          open
          onOpenChange={setDialogOpen}
          initial={branchId ? { branchIds: [branchId] } : {}}
          onSuccess={() => void runs.mutate()}
        />
      ) : null}
    </div>
  );
}
