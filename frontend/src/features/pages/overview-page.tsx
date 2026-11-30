"use client";
import Link from "next/link";
import { Temporal } from "@js-temporal/polyfill";
import { CalendarDays, ArrowRight } from "lucide-react";
import useSWR from "swr";
import { fetcher, recordPath } from "@/lib/api";
import type { RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { RecordList } from "@/features/records/record-list";

const sourceStatuses = [
  "Клиент пришёл",
  "Клиент не пришёл",
  "Ожидание клиента",
  "Клиент подтвердил",
] as const;

function VisitSummary() {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("legacy_visits");
  const summary = useSWR(
    canRead
      ? ["yclients-visit-summary", identity.userId, networkId, branchId]
      : null,
    async () => {
      const counts = await Promise.all(
        [undefined, ...sourceStatuses].map(async (status) => {
          const page = await fetcher<RecordPage>(
            recordPath("legacy_visits", networkId, {
              limit: 1,
              ...(branchId ? { "filter.branch_id": branchId } : {}),
              ...(status ? { "filter.status": status } : {}),
            }),
          );
          return page.total;
        }),
      );
      return { total: counts[0], statuses: counts.slice(1) };
    },
    { refreshInterval: 30000, keepPreviousData: false },
  );
  if (!canRead) return null;
  const report = summary.data;
  const total = report?.total ?? 0;
  const other = total - (report?.statuses.reduce((a, b) => a + b, 0) ?? 0);
  return (
    <section className="rounded-xl border bg-card p-5 shadow-sm">
      <h2 className="text-lg font-semibold">Записи</h2>
      {summary.error ? (
        <div className="mt-4">
          <ErrorState
            error={summary.error.message}
            onRetry={() => void summary.mutate()}
          />
        </div>
      ) : !report ? (
        <LoadingState label="Загружаем записи…" />
      ) : (
        <Table className="mt-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Статус</TableHead>
              <TableHead scope="col" className="text-right">
                Записей
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sourceStatuses.map((status, index) => (
              <TableRow key={status}>
                <TableCell>{status}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {report.statuses[index].toLocaleString("ru-RU")}
                </TableCell>
              </TableRow>
            ))}
            {other > 0 ? (
              <TableRow>
                <TableCell>Другой статус</TableCell>
                <TableCell className="text-right tabular-nums">
                  {other.toLocaleString("ru-RU")}
                </TableCell>
              </TableRow>
            ) : null}
            <TableRow className="font-semibold">
              <TableCell>Всего</TableCell>
              <TableCell className="text-right tabular-nums">
                {total.toLocaleString("ru-RU")}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )}
    </section>
  );
}

export function OverviewPage() {
  const { timeZone, branchId, networkId } = useWorkspace();
  const today = Temporal.Now.plainDateISO(timeZone);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Рабочий день"
        description={new Intl.DateTimeFormat("ru-RU", {
          timeZone,
          day: "numeric",
          month: "long",
          weekday: "long",
        }).format(new Date())}
      >
        <Button asChild>
          <Link href="/calendar">
            <CalendarDays data-icon="inline-start" />
            Открыть журнал
          </Link>
        </Button>
      </PageHeader>
      <section className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-lg font-semibold">Сегодня в расписании</h2>
          <Button variant="ghost" asChild>
            <Link href="/hints">
              Задачи и подсказки
              <ArrowRight data-icon="inline-end" />
            </Link>
          </Button>
        </div>
        <RecordList
          key={`${networkId}:${branchId}`}
          embedded
          definition={{
            module: "visits",
            title: "Сегодня в расписании",
            description: "",
            columns: [
              "starts_at",
              "client_id",
              "employee_id",
              "resource_id",
              "state_id",
            ],
            branchField: "branch_id",
          }}
          fixedFilters={{
            "from.starts_at": today
              .toZonedDateTime(timeZone)
              .toInstant()
              .toString(),
            "to.starts_at": today
              .add({ days: 1 })
              .toZonedDateTime(timeZone)
              .toInstant()
              .toString(),
          }}
        />
      </section>
      <VisitSummary />
    </div>
  );
}
