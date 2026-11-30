"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { api } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordDetail } from "@/features/records/record-detail";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { FilterBar } from "@/components/shared/filter-bar";
import { Pagination } from "@/components/shared/pagination";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  blocksCachedHistory,
  clientVisitAttendance,
  clientVisitDate,
  clientVisitHistoryPath,
  historyDateError,
  validateClientVisitPage,
  validateHistoryDetail,
  type ClientVisitContext,
  type ClientVisitQuery,
  type ClientVisitRow,
} from "./client-visit-history-model";

const columns: DataColumn<ClientVisitRow>[] = [
  { key: "dateLocal", label: "Дата", render: clientVisitDate },
  {
    key: "attendance",
    label: "Явка",
    render: (row) => clientVisitAttendance(row.attendance),
  },
  {
    key: "serviceNames",
    label: "Услуги",
    render: (row) => (
      <span className="wrap-anywhere">
        {row.serviceNames.join(", ") || "Не указаны"}
      </span>
    ),
  },
  {
    key: "statusLabel",
    label: "Статус",
    render: (row) => row.statusLabel || "Нет данных",
  },
  {
    key: "employeeName",
    label: "Сотрудник",
    render: (row) => row.employeeName || "Не указан",
  },
  {
    key: "branchName",
    label: "Филиал",
    render: (row) => row.branchName || "Не указан",
  },
];
const filterFields = [
  { id: "from", type: "date" as const, label: "С даты" },
  { id: "to", type: "date" as const, label: "По дату" },
];

export function ClientVisitHistory({
  clientId,
  onClientOpen,
  onUpdated,
}: {
  clientId: string;
  onClientOpen: (id: string) => void;
  onUpdated: () => void;
}) {
  const { identity, networkId, branchId, schema, timeZone } = useWorkspace();
  const context = { networkId, branchId, clientId };
  const scope = JSON.stringify([
    identity.userId,
    context,
    timeZone,
    schema.actor,
    schema.permissions,
  ]);
  return (
    <ScopedClientVisitHistory
      key={scope}
      scope={scope}
      context={context}
      onClientOpen={onClientOpen}
      onUpdated={onUpdated}
    />
  );
}
function ScopedClientVisitHistory({
  scope,
  context,
  onClientOpen,
  onUpdated,
}: {
  scope: string;
  context: ClientVisitContext;
  onClientOpen: (id: string) => void;
  onUpdated: () => void;
}) {
  const { timeZone } = useWorkspace();
  const [filters, setFilters] = useState<Record<string, string>>({
    from: "",
    to: "",
  });
  const [limit, setLimit] = useState(20);
  const query = { from: filters.from, to: filters.to, limit };
  const dateError = historyDateError(query.from, query.to);
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <FilterBar
        fields={filterFields}
        value={filters}
        timeZone={timeZone}
        onChange={setFilters}
      />
      {dateError ? (
        <ErrorState error={dateError} />
      ) : (
        <ClientVisitPages
          key={JSON.stringify(query)}
          scope={scope}
          context={context}
          query={query}
          onLimitChange={setLimit}
          onClientOpen={onClientOpen}
          onUpdated={onUpdated}
        />
      )}
    </div>
  );
}
function ClientVisitPages({
  scope,
  context,
  query: initialQuery,
  onLimitChange,
  onClientOpen,
  onUpdated,
}: {
  scope: string;
  context: ClientVisitContext;
  query: Omit<ClientVisitQuery, "page">;
  onLimitChange: (limit: number) => void;
  onClientOpen: (id: string) => void;
  onUpdated: () => void;
}) {
  const [pageNumber, setPageNumber] = useState(1);
  const [selected, setSelected] = useState<ClientVisitRow>();
  const query = { ...initialQuery, page: pageNumber };
  const path = clientVisitHistoryPath(context, query);
  const page = useSWR(
    ["client-visit-history", scope, path],
    async () =>
      validateClientVisitPage(await api<unknown>(path), context, query),
    { keepPreviousData: false, shouldRetryOnError: false },
  );
  const blocked = blocksCachedHistory(page.error);
  useEffect(() => {
    if (blocked) setSelected(undefined);
  }, [blocked]);
  const rows = blocked ? [] : page.data?.records ?? [];
  function refresh() {
    void page.mutate();
    onUpdated();
  }
  return (
    <>
      <div className="min-w-0 rounded-xl border bg-card shadow-sm">
        {page.error && page.data && !blocked ? (
          <ErrorState error={page.error.message} onRetry={() => void page.mutate()} />
        ) : null}
        <DataTable
          records={rows}
          columns={columns}
          caption="Визиты клиента"
          activateRows
          onRowClick={setSelected}
          loading={page.isLoading}
          error={page.data && !blocked ? undefined : page.error?.message}
          onRetry={() => void page.mutate()}
          emptyTitle="Визитов нет"
          emptyDescription=""
        />
        {page.data && !blocked ? (
          <Pagination
            inset
            total={page.data.total}
            limit={query.limit}
            offset={(pageNumber - 1) * query.limit}
            onChange={(offset) => {
              setSelected(undefined);
              setPageNumber(Math.floor(offset / query.limit) + 1);
            }}
            onPageSizeChange={onLimitChange}
          />
        ) : null}
      </div>
      {selected && !blocked ? (
        <HistoryVisitDetail
          key={selected.recordID}
          row={selected}
          context={context}
          scope={scope}
          onClose={() => setSelected(undefined)}
          onUpdated={refresh}
          onClientOpen={(id) => {
            setSelected(undefined);
            onClientOpen(id);
          }}
        />
      ) : null}
    </>
  );
}
function HistoryVisitDetail({
  row,
  context,
  scope,
  onClose,
  onUpdated,
  onClientOpen,
}: {
  row: ClientVisitRow;
  context: ClientVisitContext;
  scope: string;
  onClose: () => void;
  onUpdated: () => void;
  onClientOpen: (id: string) => void;
}) {
  const { schema } = useWorkspace();
  const path = `/v1/records/${row.reference.module}/${encodeURIComponent(row.reference.recordID)}?networkId=${encodeURIComponent(context.networkId)}`;
  const record = useSWR(
    ["client-history-visit-detail", scope, row.recordID, row.revision],
    async () => validateHistoryDetail(await api<unknown>(path), row, context),
    { keepPreviousData: false, shouldRetryOnError: false },
  );
  const definition = schema.modules.find(
    (module) => module.handle === row.reference.module,
  );
  if (record.data && definition && !blocksCachedHistory(record.error))
    return (
      <RecordDetail
        module={definition}
        record={record.data}
        onClose={onClose}
        onRefresh={onUpdated}
        onClientOpen={onClientOpen}
      />
    );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Визит</SheetTitle>
        </SheetHeader>
        <div className="px-6 pb-6">
          {record.error ? (
            <ErrorState
              error={record.error.message}
              onRetry={() => void record.mutate()}
            />
          ) : !definition ? (
            <ErrorState error="Карточка визита недоступна" />
          ) : (
            <LoadingState />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
