"use client";

import useSWRInfinite from "swr/infinite";
import { api } from "@/lib/api";
import { dateLabel, money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState, LoadingState } from "@/components/shared/async-state";

type Change = {
  field: string;
  label: string;
  type?: string;
  before: string | null;
  after: string | null;
};
export type VisitHistoryEvent = {
  id: string;
  occurredAt: string;
  author: { name: string };
  action: string;
  label: string;
  reason?: string;
  changes: Change[];
};
type Page = {
  visitId: string;
  networkId: string;
  revision: number;
  events: VisitHistoryEvent[];
  nextCursor: string | null;
};

export function validateVisitHistoryPage(
  value: Page,
  networkId: string,
  visitId: string,
) {
  if (
    !value ||
    value.networkId !== networkId ||
    value.visitId !== visitId ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !Array.isArray(value.events) ||
    value.events.length > 25 ||
    !(
      value.nextCursor === null ||
      (typeof value.nextCursor === "string" && value.nextCursor.length <= 4096)
    )
  )
    throw new Error("Не удалось подтвердить историю выбранной записи");
  const ids = new Set<string>();
  for (const e of value.events) {
    if (
      !e ||
      typeof e.id !== "string" ||
      ids.has(e.id) ||
      !Number.isFinite(Date.parse(e.occurredAt)) ||
      typeof e.author?.name !== "string" ||
      typeof e.label !== "string" ||
      !Array.isArray(e.changes) ||
      e.changes.length > 32 ||
      e.changes.some(
        (c) =>
          !c ||
          typeof c.field !== "string" ||
          typeof c.label !== "string" ||
          !(c.before === null || typeof c.before === "string") ||
          !(c.after === null || typeof c.after === "string"),
      )
    )
      throw new Error("История записи изменилась. Повторите загрузку.");
    ids.add(e.id);
  }
  return value;
}
export function VisitHistory({ record, showTitle = true }: { record: RecordData; showTitle?: boolean }) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.module,
    record.recordID,
    record.revision,
    schema.actor,
    schema.permissions,
  ]);
  if (
    !["visits", "legacy_visits"].includes(record.module) ||
    !schema.modules.some((module) => module.handle === record.module) ||
    (schema.permissions.readableModules && !schema.permissions.readableModules.includes(record.module)) ||
    record.network_id !== networkId ||
    !branches.some((b) => b.recordID === record.branch_id) ||
    (branchId && record.branch_id !== branchId)
  )
    return null;
  return <ScopedVisitHistory key={scope} record={record} scope={scope} showTitle={showTitle} />;
}
function ScopedVisitHistory({
  record,
  scope,
  showTitle,
}: {
  record: RecordData;
  scope: string;
  showTitle: boolean;
}) {
  const { networkId, timeZone, branches } = useWorkspace();
  const zone = String(
    branches.find((b) => b.recordID === record.branch_id)?.timezone ?? timeZone,
  );
  const result = useSWRInfinite<Page>(
    (index: number, previous: Page | null) => {
      if (index > 0 && !previous?.nextCursor) return null;
      return ["visit-history", scope, previous?.nextCursor ?? ""] as const;
    },
    async (key: readonly [string, string, string]) => {
      const params = new URLSearchParams({ networkId, limit: "25" });
      if (key[2]) params.set("cursor", key[2]);
      return validateVisitHistoryPage(
        await api<Page>(`/v1/${record.module === "legacy_visits" ? "legacy-visits" : "visits"}/${record.recordID}/history?${params}`),
        networkId,
        record.recordID,
      );
    },
    { keepPreviousData: false, revalidateFirstPage: false },
  );
  const pages = result.data ?? [],
    seen = new Set<string>();
  let duplicate = false;
  const events = pages
    .flatMap((page) => page.events)
    .filter((e) => {
      if (seen.has(e.id)) {
        duplicate = true;
        return false;
      }
      seen.add(e.id);
      return true;
    });
  const retry = () => {
    void result.setSize(1).then(() => result.mutate());
  };
  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      aria-label="История изменений записи"
    >
      {showTitle ? <h3 className="font-semibold">История изменений</h3> : null}
      {result.error || duplicate ? (
        <ErrorState
          error={
            duplicate
              ? "История изменилась. Обновите список."
              : result.error.message
          }
          onRetry={retry}
        />
      ) : !result.data ? (
        <LoadingState />
      ) : events.length ? (
        <VisitHistoryEvents events={events} timeZone={zone} />
      ) : (
        <p className="text-muted-foreground">Изменений пока нет</p>
      )}
      {!result.error && !duplicate && pages.at(-1)?.nextCursor ? (
        <Button
          variant="outline"
          disabled={result.isValidating}
          onClick={() => void result.setSize(result.size + 1)}
        >
          {result.isValidating ? "Загрузка…" : "Показать ещё"}
        </Button>
      ) : null}
    </section>
  );
}
export function VisitHistoryEvents({
  events,
  timeZone,
}: {
  events: VisitHistoryEvent[];
  timeZone: string;
}) {
  const display = (change: Change, value: string | null) => {
    if (value === null) return "—";
    if (
      change.field === "discount_bps" &&
      /^\d+$/.test(value) &&
      Number(value) <= 10000
    )
      return `${new Intl.NumberFormat("ru-RU", {
        maximumFractionDigits: 2,
      }).format(Number(value) / 100)}%`;
    if (change.type === "T" && Number.isFinite(Date.parse(value)))
      return dateLabel(value, timeZone, true);
    if (change.type === "M" && /^-?\d+$/.test(value)) return money(value);
    return value;
  };
  return (
    <ol className="flex min-w-0 flex-col gap-3">
      {events.map((e) => (
        <li key={e.id}>
          <Card size="sm" className="min-w-0">
            <CardHeader>
              <CardTitle>{e.label}</CardTitle>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
                <span>{e.author.name}</span>
                <time dateTime={e.occurredAt}>
                  {dateLabel(e.occurredAt, timeZone, true)}
                </time>
              </div>
            </CardHeader>
            {e.changes.length || e.reason ? (
              <CardContent className="flex min-w-0 flex-col gap-2">
                <dl className="flex min-w-0 flex-col gap-2">
                  {e.changes.map((c) => (
                    <div key={c.field} className="flex min-w-0 flex-col gap-1">
                      <dt className="text-sm text-muted-foreground">
                        {c.label}
                      </dt>
                      <dd className="text-sm whitespace-pre-wrap wrap-anywhere">
                        {display(c, c.before)} → {display(c, c.after)}
                      </dd>
                    </div>
                  ))}
                </dl>
                {e.reason ? (
                  <p className="text-sm whitespace-pre-wrap wrap-anywhere">
                    {e.reason}
                  </p>
                ) : null}
              </CardContent>
            ) : null}
          </Card>
        </li>
      ))}
    </ol>
  );
}
