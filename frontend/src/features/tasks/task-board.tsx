"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowUpRight, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";
import { RecordLabels } from "@/features/records/record-value";
import { ReferenceLabel } from "@/features/records/reference-picker";
import type { FieldDefinition, RecordData } from "@/lib/types";
import { dateLabel } from "@/lib/format";
import {
  groupTasks,
  taskBucketLabels,
  taskBuckets,
  taskTimeZoneFor,
  taskTitle,
  type TaskRecord,
} from "./task-utils";

// Synthetic stories and boards without references do not need workspace reads.
function BoardLabels({
  records,
  fields,
  children,
}: {
  records: RecordData[];
  fields: FieldDefinition[];
  children: ReactNode;
}) {
  return fields.some((field) => field.reference) ? (
    <RecordLabels records={records} fields={fields}>
      {children}
    </RecordLabels>
  ) : (
    children
  );
}

function TaskCard({
  task,
  timeZone,
  onSelect,
}: {
  task: TaskRecord;
  timeZone: string;
  onSelect: (task: TaskRecord) => void;
}) {
  const leadId = String(task.lead_id ?? "");
  const clientId = String(task.client_id ?? "");
  return (
    <Card
      size="sm"
      role="button"
      tabIndex={0}
      className="cursor-pointer transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:border-ring"
      onClick={() => onSelect(task)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(task);
        }
      }}
    >
      <CardHeader className="gap-2">
        <CardTitle>
          <Button
            type="button"
            variant="ghost"
            className="h-auto w-full justify-start px-0 text-left whitespace-normal"
            onClick={(event) => {
              event.stopPropagation();
              onSelect(task);
            }}
          >
            {taskTitle(task)}
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 text-sm">
        {clientId ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Клиент</span>
            <Link
              href={`/clients/${encodeURIComponent(clientId)}`}
              className="min-w-0 break-words font-medium underline-offset-4 hover:underline"
              onClick={(event) => event.stopPropagation()}
            >
              <ReferenceLabel module="clients" value={clientId} />
              <ArrowUpRight
                aria-hidden="true"
                className="ml-1 inline size-3.5"
              />
            </Link>
          </div>
        ) : null}
        {leadId ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Сделка</span>
            <Link
              href={`/leads?leadId=${encodeURIComponent(leadId)}`}
              className="min-w-0 break-words font-medium underline-offset-4 hover:underline"
              onClick={(event) => event.stopPropagation()}
            >
              <ReferenceLabel module="leads" value={leadId} />
              <ArrowUpRight
                aria-hidden="true"
                className="ml-1 inline size-3.5"
              />
            </Link>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Срок</span>
          <span>
            {task.due_at ? dateLabel(task.due_at, timeZone, true) : "Без срока"}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

export function TaskBoard({
  records,
  loading,
  error,
  timeZone,
  today,
  branches,
  fields,
  onSelect,
  hasMore,
  loaded,
  onLoadMore,
  loadingMore,
}: {
  records: TaskRecord[];
  loading?: boolean;
  error?: string;
  timeZone: string;
  today: string;
  branches: RecordData[];
  fields: FieldDefinition[];
  onSelect: (task: TaskRecord) => void;
  hasMore: boolean;
  loaded: number;
  onLoadMore: () => void;
  loadingMore?: boolean;
}) {
  if (error) return <ErrorState error={error} onRetry={onLoadMore} />;
  if (loading && records.length === 0) return <LoadingState />;
  if (records.length === 0)
    return <EmptyState title="Задач не найдено" description="" />;
  const grouped = groupTasks(records, today, timeZone, branches);
  return (
    <div
      role="region"
      aria-label="Доска задач"
      className="flex min-w-0 flex-col gap-4"
    >
      <BoardLabels
        records={records as RecordData[]}
        fields={fields.filter((field) => field.reference)}
      >
        <div className="grid min-w-0 gap-4 xl:grid-cols-5">
          {taskBuckets.map((bucket) => (
            <section
              key={bucket}
              className="flex min-w-0 flex-col gap-3 rounded-xl border bg-muted/30 p-3"
              aria-labelledby={`task-bucket-${bucket}`}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 id={`task-bucket-${bucket}`} className="font-medium">
                  {taskBucketLabels[bucket]}
                </h2>
                <span className="text-sm tabular-nums text-muted-foreground">
                  {hasMore
                    ? `Загружено ${grouped[bucket].length}`
                    : grouped[bucket].length}
                </span>
              </div>
              {grouped[bucket].length ? (
                <div className="flex flex-col gap-3">
                  {grouped[bucket].map((task) => (
                    <TaskCard
                      key={task.recordID}
                      task={task}
                      timeZone={taskTimeZoneFor(task, branches, timeZone)}
                      onSelect={onSelect}
                    />
                  ))}
                </div>
              ) : (
                <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                  {hasMore ? "В загруженной части задач нет" : "Нет задач"}
                </p>
              )}
            </section>
          ))}
        </div>
      </BoardLabels>
      {hasMore ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore ? (
              <LoaderCircle className="animate-spin" data-icon="inline-start" />
            ) : null}
            {loadingMore ? "Загружаем…" : "Загрузить ещё"}
          </Button>
          <span className="text-sm text-muted-foreground" aria-live="polite">
            Показано {loaded}, есть ещё
          </span>
        </div>
      ) : null}
    </div>
  );
}
