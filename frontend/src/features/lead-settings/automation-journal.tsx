"use client";

import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import dynamic from "next/dynamic";
import { RefreshCw } from "lucide-react";
import { fetcher, recordPath } from "@/lib/api";
import { dateLabel } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { FilterBar } from "@/components/shared/filter-bar";
import { Pagination } from "@/components/shared/pagination";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardHeader,
  CardTitle,
  CardAction,
  CardContent,
} from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  automationStates,
  journalContext,
  journalLinks,
  journalOutcome,
  journalReason,
  journalReasonLabel,
} from "./automation-model";
import { AutomationReconcileButton } from "./automation-reconcile-button";

const RecordDetail = dynamic(
  () =>
    import("@/features/records/record-detail").then(
      (module) => module.RecordDetail,
    ),
  { ssr: false },
);
type LinkedRecord = { id: string; module: string; label: string };

function LinkedRecordSheet({
  link,
  onClose,
}: {
  link: LinkedRecord;
  onClose: () => void;
}) {
  const { networkId, schema } = useWorkspace();
  const module = schema.modules.find((item) => item.handle === link.module);
  const result = useSWR<RecordData>(
    module
      ? `/v1/records/${encodeURIComponent(link.module)}/${encodeURIComponent(link.id)}?networkId=${encodeURIComponent(networkId)}`
      : null,
    fetcher,
  );
  if (module && result.data)
    return (
      <RecordDetail
        module={module}
        record={result.data}
        onClose={onClose}
        onRefresh={() => void result.mutate()}
      />
    );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent aria-describedby={undefined}>
        <SheetHeader>
          <SheetTitle>{link.label}</SheetTitle>
        </SheetHeader>
        <div className="px-4">
          {!module ? (
            <ErrorState error="Нет доступа к связанному разделу." />
          ) : result.error ? (
            <ErrorState
              error={result.error.message ?? "Запись недоступна."}
              onRetry={() => void result.mutate()}
            />
          ) : (
            <LoadingState />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function AutomationJournal() {
  const workspace = useWorkspace();
  return (
    <AutomationJournalSession
      key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}`}
    />
  );
}

function AutomationJournalSession() {
  const { networkId, branchId, schema, timeZone } = useWorkspace();
  const [filters, setFilters] = useState<Record<string, string>>({ state: "" });
  const [offset, setOffset] = useState(0);
  const [link, setLink] = useState<LinkedRecord>();
  const readable =
    schema.modules.some((module) => module.handle === "scheduled_actions") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("scheduled_actions"));
  const path = recordPath("scheduled_actions", networkId, {
    "filter.action_code": "lead_automation",
    "filter.branch_id": branchId || undefined,
    "filter.state": filters.state || undefined,
    limit: 25,
    offset,
    sort: "due_at",
    direction: "desc",
  });
  const data = useSWR<RecordPage>(readable ? path : null, fetcher);
  const columns: DataColumn[] = [
    {
      key: "run",
      label: "Запуск / шаг",
      render: (record) => {
        const { payload, request } = journalContext(record);
        return (
          <div className="flex flex-col gap-1">
            <span
              className="max-w-64 truncate"
              title={String(request.runId ?? payload.runId ?? record.recordID)}
            >
              {String(request.runId ?? payload.runId ?? record.recordID)}
            </span>
            <span className="text-xs text-muted-foreground">
              Шаг{" "}
              {String(
                request.stepId ??
                  payload.stepId ??
                  payload.step ??
                  request.stepIndex ??
                  payload.effectIndex ??
                  "—",
              )}{" "}
              · правило {String(request.ruleId ?? payload.ruleId ?? "—")} · v
              {String(payload.ruleVersion ?? "—")}
            </span>
          </div>
        );
      },
    },
    {
      key: "due_at",
      label: "Срок",
      render: (record) => dateLabel(record.due_at, timeZone, true),
    },
    {
      key: "state",
      label: "Состояние",
      render: (record) => {
        const reason = journalReason(record);
        const outcome = journalOutcome(record);
        return (
          <div className="flex flex-col items-start gap-1">
            <Badge
              variant={
                outcome === "failed"
                  ? "destructive"
                  : ["completed", "confirmed"].includes(outcome)
                    ? "success"
                    : ["cancelled", "skipped", "needs_attention"].includes(
                          outcome,
                        )
                      ? "warning"
                      : "secondary"
              }
            >
              {automationStates[outcome] ?? outcome}
            </Badge>
            {reason ? (
              <span
                className="max-w-80 wrap-anywhere text-xs text-muted-foreground"
                title={reason}
              >
                {journalReasonLabel(record)}
              </span>
            ) : null}
            <span className="text-xs text-muted-foreground">
              Попыток: {String(record.attempts ?? "0")}
            </span>
          </div>
        );
      },
    },
    {
      key: "links",
      label: "Связанные записи",
      render: (record) => (
        <div className="flex flex-wrap gap-1">
          {journalLinks(record).map((item) =>
            item.href ? (
              <Button
                key={`${item.module}:${item.id}`}
                variant="link"
                size="sm"
                asChild
              >
                <Link href={item.href}>{item.label}</Link>
              </Button>
            ) : (
              <Button
                key={`${item.module}:${item.id}`}
                type="button"
                variant="link"
                size="sm"
                onClick={() => setLink(item)}
              >
                {item.label}
              </Button>
            ),
          )}
        </div>
      ),
    },
    {
      key: "resume",
      label: "",
      render: (record) => {
        const { payload } = journalContext(record);
        return journalOutcome(record) === "needs_attention" &&
          payload.send &&
          schema.permissions.actions.includes("WF-15") ? (
          <AutomationReconcileButton
            actionId={record.recordID}
            onChanged={() => void data.mutate()}
          />
        ) : null;
      },
    },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Журнал автоматизаций</CardTitle>
        <CardAction>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            disabled={!readable || data.isLoading}
            aria-label="Обновить журнал автоматизаций"
            onClick={() => void data.mutate()}
          >
            <RefreshCw aria-hidden />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FilterBar
          fields={[
            {
              id: "state",
              type: "select",
              label: "Очередь",
              options: [
                "pending",
                "claimed",
                "retry",
                "done",
                "cancelled",
                "failed",
              ].map((value) => ({ value, label: automationStates[value] })),
            },
          ]}
          value={filters}
          onChange={(value) => {
            setFilters(value);
            setOffset(0);
            setLink(undefined);
          }}
        >
          <PageBranchFilter />
        </FilterBar>
        {!readable ? (
          <ErrorState error="Нет доступа к журналу автоматизаций." />
        ) : (
          <>
            <DataTable
              columns={columns}
              records={data.data?.records ?? []}
              loading={data.isLoading}
              error={data.error?.message}
              onRetry={() => void data.mutate()}
              caption="Запуски и шаги автоматизаций в выбранном филиале"
              emptyTitle="Запусков пока нет"
              emptyDescription="Журнал появится после событий по включённым правилам."
            />
            {data.data ? (
              <Pagination
                total={data.data.total}
                offset={offset}
                limit={25}
                onChange={(value) => {
                  setOffset(value);
                  setLink(undefined);
                }}
              />
            ) : null}
          </>
        )}
      </CardContent>
      {link ? (
        <LinkedRecordSheet
          key={`${link.module}:${link.id}`}
          link={link}
          onClose={() => setLink(undefined)}
        />
      ) : null}
    </Card>
  );
}
