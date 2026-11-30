"use client";

import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ErrorState } from "@/components/shared/async-state";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { fetcher, recordPath } from "@/lib/api";
import { dateLabel, money, recordLabel } from "@/lib/format";
import type { RecordPage } from "@/lib/types";

type Debtor = {
  clientId: string;
  clientName: string | null;
  branchId: string;
  sourceId: string | null;
  outstandingMinor: string;
  overdueMinor: string;
  lastVisitAt: string | null;
};
type DebtorPage = {
  total: number;
  debtors: Debtor[];
  outstandingMinor: string;
  overdueMinor: string;
  sourceTotals: { sourceId: string | null; outstandingMinor: string; overdueMinor: string }[];
};
const PAGE_SIZE = 25;

export function debtorsPath(networkId: string, branchId: string, sourceId = "", offset = 0) {
  const params = new URLSearchParams({ networkId, limit: String(PAGE_SIZE), offset: String(offset) });
  if (branchId) params.set("branchId", branchId);
  if (sourceId) params.set("sourceId", sourceId);
  return `/v1/finance/debtors?${params}`;
}

export function DebtorsOverview() {
  const { networkId, branchId, branches, timeZone, schema } = useWorkspace();
  const [sourceId, setSourceId] = useState("");
  const [offset, setOffset] = useState(0);
  const required = ["receivables", "clients", "sale_items", "sales", "visits", "lifecycle_states"];
  const canRead = required.every((handle) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules || schema.permissions.readableModules.includes(handle)),
  );
  const canReadSources = !schema.permissions.readableModules || schema.permissions.readableModules.includes("channels");
  const canRemind = schema.permissions.actions.includes("WF-18") &&
    (!schema.permissions.readableModules || schema.permissions.readableModules.includes("communication_threads"));
  const page = useSWR<DebtorPage>(canRead ? debtorsPath(networkId, branchId, sourceId, offset) : null, fetcher);
  const sources = useSWR<RecordPage>(
    canRead && canReadSources ? recordPath("channels", networkId, { limit: 500 }) : null,
    fetcher,
  );
  if (!canRead) return null;
  const branchNames = new Map(branches.map((branch) => [branch.recordID, recordLabel(branch)]));
  const sourceNames = new Map((sources.data?.records ?? []).map((source) => [source.recordID, recordLabel(source)]));
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>Должники</CardTitle>
        {canReadSources ? (
          <NativeSelect
            aria-label="Источник продажи"
            value={sourceId}
            onChange={(event) => { setSourceId(event.target.value); setOffset(0); }}
          >
            <NativeSelectOption value="">Все источники</NativeSelectOption>
            {sources.data?.records.map((source) => (
              <NativeSelectOption key={source.recordID} value={source.recordID}>
                {recordLabel(source)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : null}
      </CardHeader>
      <CardContent>
        {page.error ? (
          <ErrorState error={page.error.message} onRetry={() => void page.mutate()} />
        ) : !page.data ? (
          <p className="text-sm text-muted-foreground">Загрузка…</p>
        ) : page.data.total === 0 ? (
          <p className="text-sm text-muted-foreground">Долгов нет</p>
        ) : (
          <div className="space-y-3">
            <dl className="flex flex-wrap gap-x-8 gap-y-2 border-b pb-3 text-sm">
              <div className="flex gap-2"><dt className="text-muted-foreground">Весь долг</dt><dd className="font-medium tabular-nums">{money(page.data.outstandingMinor)}</dd></div>
              <div className="flex gap-2"><dt className="text-muted-foreground">Просрочено</dt><dd className="font-medium tabular-nums">{money(page.data.overdueMinor)}</dd></div>
            </dl>
            {page.data.sourceTotals.length > 1 ? (
              <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                {page.data.sourceTotals.map((source) => (
                  <div key={source.sourceId ?? "unknown"} className="flex gap-2">
                    <span className="text-muted-foreground">{source.sourceId ? sourceNames.get(source.sourceId) ?? `Источник ${source.sourceId}` : "Не указан"}</span>
                    <span className="tabular-nums">{money(source.outstandingMinor)}</span>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-left text-sm">
                <thead className="border-b text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-2 pr-4 font-medium">Клиент</th>
                    <th scope="col" className="py-2 pr-4 font-medium">Филиал</th>
                    <th scope="col" className="py-2 pr-4 font-medium">Источник</th>
                    <th scope="col" className="py-2 pr-4 text-right font-medium">Долг</th>
                    <th scope="col" className="py-2 pr-4 text-right font-medium">Просрочено</th>
                    <th scope="col" className="py-2 font-medium">Последний визит</th>
                    {canRemind ? <th scope="col" className="py-2 text-right font-medium">Действие</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {page.data.debtors.map((debtor) => (
                    <tr key={`${debtor.clientId}:${debtor.branchId}:${debtor.sourceId ?? ""}`} className="border-b last:border-b-0">
                      <td className="py-2 pr-4">
                        <Link className="font-medium text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground" href={`/clients/${encodeURIComponent(debtor.clientId)}`}>
                          {debtor.clientName || `Клиент ${debtor.clientId}`}
                        </Link>
                      </td>
                      <td className="py-2 pr-4">{branchNames.get(debtor.branchId) ?? `Филиал ${debtor.branchId}`}</td>
                      <td className="py-2 pr-4">{debtor.sourceId ? sourceNames.get(debtor.sourceId) ?? `Источник ${debtor.sourceId}` : "Не указан"}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">{money(debtor.outstandingMinor)}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">{money(debtor.overdueMinor)}</td>
                      <td className="py-2">{dateLabel(debtor.lastVisitAt, timeZone)}</td>
                      {canRemind ? (
                        <td className="py-2 text-right">
                          <Button asChild variant="ghost" size="sm">
                            <Link href={`/clients/${encodeURIComponent(debtor.clientId)}?tab=communications`}>Напомнить</Link>
                          </Button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="text-muted-foreground">{offset + 1}–{Math.min(offset + PAGE_SIZE, page.data.total)} из {page.data.total}</span>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Назад</Button>
                <Button type="button" variant="outline" size="sm" disabled={offset + PAGE_SIZE >= page.data.total} onClick={() => setOffset(offset + PAGE_SIZE)}>Далее</Button>
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
