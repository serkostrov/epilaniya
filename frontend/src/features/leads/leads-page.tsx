"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import useSWR, { SWRConfig, useSWRConfig } from "swr";
import useSWRInfinite, { unstable_serialize } from "swr/infinite";
import { List, Plus, Rows3, RotateCcw } from "lucide-react";
import { ApiError, executeAction, fetcher, recordPath } from "@/lib/api";
import { dateLabel, recordLabel } from "@/lib/format";
import type {
  CursorRecordPage,
  FieldDefinition,
  RecordData,
  RecordPage,
} from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { DataTable } from "@/components/shared/data-table";
import {
  ErrorState,
  EmptyState,
  LoadingState,
} from "@/components/shared/async-state";
import { RecordLabels, RecordValue } from "@/features/records/record-value";
import { RecordList } from "@/features/records/record-list";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  recordListRequestScope,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";
import { leadListCursorPath, loadLeadListPage } from "./lead-list-cursor";
import { lists } from "@/features/records/catalog";
import {
  DebtOverview,
  financeSummaryPath,
  cashSummaryPath,
} from "@/features/finance/finance-overview";
import { DebtorsOverview } from "@/features/finance/debtors-overview";
import { getLeadTimelineKey } from "@/features/communications/lead-timeline-key";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type {
  LeadBoardTransition,
  LeadCardLabels,
  LeadBoardColumn,
} from "./lead-board";
import {
  LeadBoardDndProvider,
  LeadColumn,
  leadBoardScrollerClassName,
} from "./lead-board";
import { getLeadDetailKey, LeadDetail } from "./lead-detail";
import { sortLeadStates, transitionNeedsReason } from "./lead-utils";
import { useLeadStageOptions } from "./lead-stage-options";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type IntentScope,
} from "@/features/commands/intent";
import type { Draft } from "@/features/commands/schema-model";
import {
  LeadCardSettingsButton,
  LeadCardSettingsDrawer,
  useLeadCardPreferences,
} from "./lead-card-settings";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);
const CalendarClientDetail = dynamic(
  () =>
    import("@/features/calendar/calendar-client-detail").then(
      (module) => module.CalendarClientDetail,
    ),
  { ssr: false },
);

type LeadFilters = {
  q: string;
  branch: string;
  owner: string;
  pipeline: string;
};
type LeadCommand = {
  code: string;
  initial: Record<string, unknown>;
  leadScope: string | null;
};
type LeadRefreshSignal = { version: number; stageIds?: string[] };

const LEAD_PAGE_SIZE = 20;

function isAuthorizationError(error: unknown) {
  return (
    error instanceof ApiError && (error.status === 401 || error.status === 403)
  );
}

const salesDefinition = {
  module: "sales",
  title: "Продажи",
  description: "Проведённые продажи и история продуктов",
  columns: ["number", "client_id", "sold_at", "total_minor", "state"],
  branchField: "branch_id",
  dateField: "sold_at",
  statusField: "state",
  primaryAction: "WF-08",
  actions: ["WF-11"],
};

function useDebouncedFilters(filters: LeadFilters) {
  const [settled, setSettled] = useState(filters);
  const serialized = JSON.stringify(filters);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(JSON.parse(serialized)), 250);
    return () => clearTimeout(timer);
  }, [serialized]);
  return settled;
}

function useLeadReferences(enabled: boolean) {
  const { networkId } = useWorkspace();
  const employees = useSWR<RecordPage>(
    enabled
      ? recordPath("employees", networkId, {
          limit: 500,
          sort: "full_name",
          direction: "asc",
          "filter.status": "active",
        })
      : null,
    fetcher,
  );
  return employees;
}

function useLeadConfiguration() {
  const { networkId } = useWorkspace();
  const stages = useSWR<RecordPage>(
    recordPath("lifecycle_states", networkId, {
      limit: 500,
      sort: "sort_order",
      direction: "asc",
      "filter.entity_kind": "lead",
      "filter.active": "true",
    }),
    fetcher,
  );
  return { stages };
}

function LeadColumnData({
  stage,
  filters,
  canDropLead,
  onSelect,
  timeZone,
  cardPreferences,
  disabled,
  refreshSignal,
  polling,
}: {
  stage: RecordData;
  filters: LeadFilters;
  canDropLead: (
    lead: RecordData,
    targetStageId: string,
  ) => LeadBoardTransition | undefined;
  onSelect: (lead: RecordData) => void;
  timeZone: string;
  cardPreferences: import("./lead-board").LeadCardPreferences;
  disabled: boolean;
  refreshSignal?: LeadRefreshSignal;
  polling: boolean;
}) {
  const { identity, networkId, branchId, branches, schema } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    branchId,
    schema.actor,
    schema.permissions,
  ]);
  const getKey = useCallback(
    (pageIndex: number, previousPageData: CursorRecordPage | null) => {
      if (pageIndex > 0 && !previousPageData?.nextCursor) return null;
      const path = recordPath("leads", networkId, {
        limit: LEAD_PAGE_SIZE,
        pagination: "cursor",
        cursor: previousPageData?.nextCursor ?? undefined,
        sort: "createdAt",
        direction: "desc",
        q: filters.q,
        ...(filters.branch ? { "filter.branch_id": filters.branch } : {}),
        ...(filters.owner
          ? { "filter.responsible_employee_id": filters.owner }
          : {}),
        "filter.stage_id": stage.recordID,
      });
      return [path, scope] as const;
    },
    [
      filters.branch,
      filters.owner,
      filters.q,
      filters.pipeline,
      networkId,
      scope,
      stage.recordID,
    ],
  );
  const result = useSWRInfinite<CursorRecordPage>(
    getKey,
    ([path]) => fetcher(path),
    {
      refreshInterval: polling ? 3000 : 0,
      dedupingInterval: 2500,
      revalidateAll: true,
      revalidateFirstPage: true,
      persistSize: false,
      keepPreviousData: false,
    },
  );
  const lastRefreshVersion = useRef(0);
  useEffect(() => {
    if (
      !refreshSignal ||
      refreshSignal.version === 0 ||
      lastRefreshVersion.current === refreshSignal.version
    ) {
      return;
    }
    lastRefreshVersion.current = refreshSignal.version;
    if (
      !refreshSignal.stageIds?.length ||
      refreshSignal.stageIds.includes(String(stage.recordID))
    ) {
      void result.mutate();
    }
  }, [refreshSignal, result.mutate, stage.recordID]);
  const records = useMemo(
    () =>
      Array.from(
        new Map(
          (result.data ?? [])
            .flatMap((page) => page?.records ?? [])
            .map((record) => [record.recordID, record]),
        ).values(),
      ),
    [result.data],
  );
  const total = records.length;
  const lastPage = result.data?.[result.data.length - 1];
  const hasMore = Boolean(lastPage?.nextCursor);
  const loadingMore =
    Boolean(result.data) &&
    result.isValidating &&
    result.size > (result.data?.length ?? 0);
  const loadMoreInFlight = useRef(false);
  const loadMore = useCallback(() => {
    if (
      !polling ||
      !hasMore ||
      result.error ||
      result.isValidating ||
      loadMoreInFlight.current
    ) {
      return;
    }
    loadMoreInFlight.current = true;
    void result
      .setSize((current) => current + 1)
      .catch(() => undefined)
      .finally(() => {
        loadMoreInFlight.current = false;
      });
  }, [polling, hasMore, result.error, result.isValidating, result.setSize]);
  const authorizationError = isAuthorizationError(result.error);
  const column: LeadBoardColumn = {
    stage,
    records: authorizationError ? [] : records,
    total: authorizationError ? 0 : total,
    loading: result.isLoading,
    loadingMore,
    hasMore,
    error: result.error?.message,
    onRetry: () => void result.mutate(),
    onLoadMore: !polling || result.error ? undefined : loadMore,
  };
  const fields = [
    { name: "client_id", reference: "clients" },
    ...(cardPreferences.owner
      ? [{ name: "responsible_employee_id", reference: "employees" }]
      : []),
    ...(cardPreferences.source
      ? [{ name: "source_id", reference: "channels" }]
      : []),
    ...(cardPreferences.service
      ? [{ name: "preferred_service_id", reference: "services" }]
      : []),
  ];
  const branchNames = new Map(
    branches.map((branch) => [branch.recordID, recordLabel(branch)]),
  );
  return (
    <RecordLabels records={column.records} fields={fields}>
      {(values, labelStatus) => {
        const label = (module: string, id: unknown) =>
          id ? (values[module]?.[String(id)] ?? "Недоступно") : null;
        const labels = (lead: RecordData): LeadCardLabels => ({
          client: label("clients", lead.client_id),
          owner: label("employees", lead.responsible_employee_id),
          source: label("channels", lead.source_id),
          service: label("services", lead.preferred_service_id),
          branch: lead.branch_id
            ? (branchNames.get(String(lead.branch_id)) ?? "Недоступно")
            : null,
        });
        return (
          <LeadColumn
            {...column}
            stageLabel={String(stage.name ?? stage.code ?? stage.recordID)}
            labels={labels}
            error={column.error ?? labelStatus.error}
            onRetry={column.error ? column.onRetry : labelStatus.retry}
            canDropLead={canDropLead}
            onSelect={onSelect}
            timeZone={timeZone}
            cardPreferences={cardPreferences}
            disabled={disabled}
          />
        );
      }}
    </RecordLabels>
  );
}

function LeadBoardData({
  stages,
  filters,
  canDropLead,
  onDrop,
  onSelect,
  timeZone,
  cardPreferences,
  disabled,
  refreshSignal,
  polling,
}: {
  stages: RecordData[];
  filters: LeadFilters;
  canDropLead: (
    lead: RecordData,
    targetStageId: string,
  ) => LeadBoardTransition | undefined;
  onDrop: (lead: RecordData, transition: LeadBoardTransition) => void;
  onSelect: (lead: RecordData) => void;
  timeZone: string;
  cardPreferences: import("./lead-board").LeadCardPreferences;
  disabled: boolean;
  refreshSignal?: LeadRefreshSignal;
  polling: boolean;
}) {
  return (
    <LeadBoardDndProvider
      stageForLead={(lead) =>
        stages.find((stage) => stage.recordID === String(lead.stage_id))
      }
      canDropLead={canDropLead}
      onDrop={onDrop}
      timeZone={timeZone}
      cardPreferences={cardPreferences}
      disabled={disabled}
    >
      <div
        className={leadBoardScrollerClassName}
        role="region"
        aria-label="Воронка сделок"
      >
        {stages.map((stage) => (
          <LeadColumnData
            key={JSON.stringify([
              stage.recordID,
              filters.q,
              filters.branch,
              filters.owner,
              filters.pipeline,
            ])}
            stage={stage}
            filters={filters}
            canDropLead={canDropLead}
            onSelect={onSelect}
            timeZone={timeZone}
            cardPreferences={cardPreferences}
            disabled={disabled}
            refreshSignal={refreshSignal}
            polling={polling}
          />
        ))}
      </div>
    </LeadBoardDndProvider>
  );
}

function LeadListView({
  filters,
  immediateFilters,
  stages,
  onSelect,
  onClientOpen,
  refreshSignal,
  polling,
}: {
  filters: LeadFilters;
  immediateFilters: LeadFilters;
  stages: RecordData[];
  onSelect: (lead: RecordData) => void;
  onClientOpen: (id: string) => void;
  refreshSignal?: LeadRefreshSignal;
  polling: boolean;
}) {
  const { identity, networkId, branchId, schema, timeZone } = useWorkspace();
  const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" }>({
    key: "createdAt",
    direction: "desc",
  });
  const module = schema.modules.find((item) => item.handle === "leads");
  const canRead = Boolean(
    module &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("leads")),
  );
  const basePath = leadListCursorPath(
    networkId,
    {
      ...filters,
      pipeline: stages.some((stage) => Boolean(stage.pipeline_code))
        ? filters.pipeline
        : undefined,
    },
    sort,
  );
  const requestScope = recordListRequestScope({
    userId: identity.userId,
    networkId,
    branchId,
    module: "leads",
    timeZone,
    basePath,
    actorBranches: schema.actor.branches,
    actorRoles: schema.actor.roles,
    actorEmployeeId: schema.actor.employeeId,
    actorSuperuser: schema.actor.superuser,
    readableModules: schema.permissions.readableModules,
  });
  const filtersPending =
    filters.q !== immediateFilters.q ||
    filters.branch !== immediateFilters.branch ||
    filters.owner !== immediateFilters.owner ||
    filters.pipeline !== immediateFilters.pipeline;
  const getPageKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead
        ? cursorRecordPageKey(requestScope, basePath, index, previous)
        : null,
    [canRead, requestScope, basePath],
  );
  const result = useSWRInfinite<ScopedCursorPage>(
    getPageKey,
    loadLeadListPage,
    {
      refreshInterval: polling ? 3000 : 0,
      dedupingInterval: 2500,
      revalidateAll: true,
      revalidateFirstPage: true,
      persistSize: false,
      keepPreviousData: false,
    },
  );
  const page = useMemo(
    () =>
      collectCursorRecords(
        filtersPending ? undefined : result.data,
        requestScope,
      ),
    [filtersPending, result.data, requestScope],
  );
  const loadingPage = useRef<{ scope: string; token: symbol } | null>(null);
  const loadMore = () => {
    if (
      !polling ||
      filtersPending ||
      !page.hasMore ||
      result.error ||
      result.isValidating ||
      loadingPage.current?.scope === requestScope
    )
      return;
    const operation = { scope: requestScope, token: Symbol() };
    loadingPage.current = operation;
    void result
      .setSize((size) => size + 1)
      .catch(() => undefined)
      .finally(() => {
        if (loadingPage.current === operation) loadingPage.current = null;
      });
  };
  const reload = () => void result.setSize(1);
  const lastRefreshVersion = useRef(0);
  useEffect(() => {
    if (
      !refreshSignal ||
      refreshSignal.version === 0 ||
      lastRefreshVersion.current === refreshSignal.version
    ) {
      return;
    }
    lastRefreshVersion.current = refreshSignal.version;
    void result.mutate();
  }, [refreshSignal, result.mutate]);
  const error = filtersPending ? undefined : result.error;
  const authorizationError = isAuthorizationError(error);
  const listRecords = authorizationError ? [] : page.records;
  if (!canRead || !module)
    return (
      <EmptyState
        title="Раздел недоступен"
        description="У вашей учётной записи нет доступа к сделкам."
      />
    );
  const fieldNames = [
    "client_id",
    "stage_id",
    "source_id",
    "responsible_employee_id",
    "next_contact_at",
  ];
  const fields = fieldNames
    .map((name) => module.fields.find((field) => field.name === name))
    .filter((field): field is FieldDefinition => Boolean(field));
  const stageById = new Map(stages.map((stage) => [stage.recordID, stage]));
  return (
    <div className="min-w-0 rounded-xl border bg-card shadow-sm">
      {error ? (
        <ErrorState error={error.message} onRetry={reload} />
      ) : (
        <RecordLabels
          records={listRecords}
          fields={fields.filter((field) => field.name !== "stage_id")}
        >
          <DataTable
            columns={fields.map((field) => ({
              key: field.name,
              label: field.label,
              sortable: true,
              render: (lead) => {
                if (field.name === "client_id" && lead.client_id) {
                  return (
                    <Button
                      type="button"
                      variant="link"
                      className="h-auto p-0 text-left font-medium whitespace-normal"
                      onClick={() => onClientOpen(String(lead.client_id))}
                    >
                      <RecordValue field={field} value={lead.client_id} />
                    </Button>
                  );
                }
                if (field.name === "stage_id") {
                  const stage = stageById.get(String(lead.stage_id));
                  return String(
                    stage?.name ?? stage?.code ?? lead.stage_id ?? "—",
                  );
                }
                if (field.name === "next_contact_at")
                  return lead.next_contact_at
                    ? dateLabel(lead.next_contact_at, timeZone, true)
                    : "—";
                return <RecordValue field={field} value={lead[field.name]} />;
              },
            }))}
            records={listRecords}
            loading={result.isLoading || filtersPending}
            onRetry={reload}
            sort={sort}
            onSort={(key) => {
              setSort((current) => ({
                key,
                direction:
                  current.key === key && current.direction === "asc"
                    ? "desc"
                    : "asc",
              }));
            }}
            onRowClick={onSelect}
            caption="Сделки"
          />
          {page.unstable ? (
            <Alert className="mx-4 mb-4">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                Список изменился во время загрузки.
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={reload}
                >
                  Обновить список
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <nav aria-label="Загрузка сделок" className="pagination" data-inset>
            <p aria-live="polite">
              {result.isLoading || filtersPending
                ? "Загрузка…"
                : listRecords.length
                  ? "Показано сделок: " +
                    new Intl.NumberFormat("ru-RU").format(listRecords.length)
                  : "Нет сделок"}
            </p>
            {page.hasMore ? (
              <Button
                type="button"
                variant="outline"
                disabled={result.isValidating || filtersPending}
                onClick={loadMore}
              >
                {result.isValidating ? "Загрузка…" : "Показать ещё"}
              </Button>
            ) : null}
          </nav>
        </RecordLabels>
      )}
    </div>
  );
}

type DropNotice = {
  kind: "error" | "unknown";
  text: string;
  request?: Record<string, unknown>;
};

export function LeadsPage() {
  const workspace = useWorkspace();
  return (
    <LeadsSession
      key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}`}
    />
  );
}

function LeadsSession() {
  const workspace = useWorkspace();
  const { mutate } = useSWRConfig();
  const [view, setView] = useState<"board" | "list">(() =>
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("view") === "list"
      ? "list"
      : "board",
  );
  const [filters, setFilters] = useState<LeadFilters>({
    q: "",
    branch: workspace.branchId,
    owner: "",
    pipeline: "default",
  });
  const settledFilters = useDebouncedFilters(filters);
  const [selectedClient, setSelectedClient] = useState<{
    id: string;
    leadScope: string | null;
  }>();
  const [lastOpenedLead, setLastOpenedLead] = useState<{
    id: string;
    stageId: string;
    revision: number;
  }>();
  const [panelContainer, setPanelContainer] = useState<HTMLElement | null>(
    null,
  );
  const boardRegion = useRef<HTMLDivElement>(null);
  const boardRef = useCallback((board: HTMLDivElement | null) => {
    boardRegion.current = board;
    setPanelContainer(board?.closest("main") ?? board?.parentElement ?? null);
  }, []);
  const searchParams = useSearchParams();
  const leadIdParam = searchParams.get("leadId");
  const requestedLeadId =
    leadIdParam && /^\d+$/.test(leadIdParam) ? leadIdParam : null;
  const preview =
    lastOpenedLead?.id === requestedLeadId ? lastOpenedLead : undefined;
  const showCollection = !requestedLeadId || Boolean(preview);
  const polling = !requestedLeadId;
  const closingLeadUrl = useRef<string | null>(null);
  const openLead = useCallback((lead: RecordData) => {
    const url = new URL(window.location.href);
    const leadId = String(lead.recordID);
    const currentLeadId = url.searchParams.get("leadId");
    if (currentLeadId === leadId) return;
    setLastOpenedLead({
      id: leadId,
      stageId: String(lead.stage_id ?? ""),
      revision: lead.revision,
    });
    setSelectedClient(undefined);
    const epilaniyaLeadBoardUrl = currentLeadId
      ? window.history.state?.epilaniyaLeadBoardUrl
      : url.href;
    url.searchParams.set("leadId", leadId);
    if (currentLeadId) {
      window.history.replaceState({ epilaniyaLeadBoardUrl }, "", url);
    } else {
      window.history.pushState({ epilaniyaLeadBoardUrl }, "", url);
    }
  }, []);
  const returnToBoardFocus = () => {
    const url = new URL(window.location.href);
    if (url.pathname !== "/leads" || url.searchParams.has("leadId")) return;
    const opener = lastOpenedLead
      ? boardRegion.current?.querySelector<HTMLElement>(
          `[data-open-record-id="${CSS.escape(lastOpenedLead.id)}"]`,
        )
      : null;
    (opener ?? panelContainer)?.focus({ preventScroll: true });
  };
  const closeLead = () => {
    const url = new URL(window.location.href);
    if (
      url.searchParams.get("leadId") !== requestedLeadId ||
      closingLeadUrl.current === url.href
    )
      return;
    setSelectedClient(undefined);
    const openedUrl = url.href;
    url.searchParams.delete("leadId");
    if (window.history.state?.epilaniyaLeadBoardUrl === url.href) {
      closingLeadUrl.current = openedUrl;
      window.history.back();
    } else {
      window.history.replaceState(null, "", url);
    }
  };

  const [command, setCommand] = useState<LeadCommand>();
  useEffect(() => {
    closingLeadUrl.current = null;
    setCommand((current) =>
      current?.leadScope === requestedLeadId ? current : undefined,
    );
    setSelectedClient((current) =>
      current?.leadScope === requestedLeadId ? current : undefined,
    );
  }, [requestedLeadId]);
  const [dropNotice, setDropNotice] = useState<DropNotice>();
  const [dropBusy, setDropBusy] = useState(false);
  const [leadRefresh, setLeadRefresh] = useState<LeadRefreshSignal>({
    version: 0,
  });
  const [cardSettingsOpen, setCardSettingsOpen] = useState(false);
  const [cardPreferences, setCardPreferences] = useLeadCardPreferences(
    workspace.identity.userId,
    workspace.networkId,
  );
  const configuration = useLeadConfiguration();
  const stageOptions = useLeadStageOptions();
  const employees = useLeadReferences(showCollection);
  const allStages = useMemo(
    () => sortLeadStates(configuration.stages.data?.records ?? []),
    [configuration.stages.data?.records],
  );
  const pipelineOptions = useMemo(
    () => [
      ...new Map(
        allStages.map((stage) => [
          String(stage.pipeline_code ?? "default"),
          {
            value: String(stage.pipeline_code ?? "default"),
            label: String(stage.pipeline_name ?? "База клиентов"),
          },
        ]),
      ).values(),
    ],
    [allStages],
  );
  const stages = allStages.filter(
    (stage) => String(stage.pipeline_code ?? "default") === filters.pipeline,
  );
  const branches = workspace.branches.map((branch) => ({
    value: branch.recordID,
    label: String(branch.name ?? branch.recordID),
  }));
  const ownerOptions = (employees.data?.records ?? []).map((employee) => ({
    value: employee.recordID,
    label: recordLabel(employee),
  }));
  const filterFields: FilterField[] = [
    {
      id: "pipeline",
      type: "select",
      label: "Воронка",
      options: pipelineOptions,
    },
    {
      id: "q",
      type: "text",
      label: "Поиск",
      placeholder: "Имя, телефон или ID сделки…",
    },
    {
      id: "branch",
      type: "select",
      label: "Филиал",
      placeholder: "Все филиалы",
      options: branches,
    },
    {
      id: "owner",
      type: "select",
      label: "Ответственный",
      placeholder: "Все сотрудники",
      options: ownerOptions,
    },
  ];
  const availableTransitions = (lead: RecordData): LeadBoardTransition[] => {
    if (
      !workspace.schema.permissions.actions.includes("WF-03") ||
      stageOptions.error
    )
      return [];
    return (stageOptions.data?.bySource?.[String(lead.stage_id)] ?? []).flatMap(
      (transition) => {
        const target = allStages.find(
          (stage) => stage.recordID === String(transition.to_state_id),
        );
        if (!target || String(target.active) === "false") return [];
        return [
          {
            ...transition,
            name:
              typeof transition.name === "string" ? transition.name : undefined,
            to_state_name: String(
              target.name ?? target.code ?? transition.to_state_id,
            ),
            to_state_code: String(target.code ?? ""),
          } as LeadBoardTransition,
        ];
      },
    );
  };
  const openCommand = (code: string, initial: Record<string, unknown>) =>
    setCommand({ code, initial, leadScope: requestedLeadId });
  const openLeadAction = (lead: RecordData, code: "WF-04" | "WF-08") => {
    const initial: Record<string, unknown> = {
      clientId: String(lead.client_id ?? ""),
      leadId: String(lead.recordID),
      ...(code === "WF-04" ? { expectedLeadRevision: lead.revision } : {}),
      ...(lead.branch_id ? { branchId: String(lead.branch_id) } : {}),
      ...(lead.source_id ? { sourceId: String(lead.source_id) } : {}),
    };
    if (lead.preferred_service_id)
      initial.items = [
        {
          ...(code === "WF-08" ? { kind: "service" } : {}),
          serviceId: String(lead.preferred_service_id),
          quantity: "1",
        },
      ];
    openCommand(code, initial);
  };
  const openTransition = (
    lead: RecordData,
    transition: LeadBoardTransition,
  ) => {
    openCommand("WF-03", {
      leadId: String(lead.recordID),
      stateId: String(transition.to_state_id),
      actionCode: String(transition.action_code ?? ""),
      expectedRevision: lead.revision,
    });
  };
  const refresh = (stageIds?: string[]) => {
    setLeadRefresh((current) => ({
      version: current.version + 1,
      stageIds: stageIds?.length ? stageIds : undefined,
    }));
    if (requestedLeadId) {
      const leadId = requestedLeadId;
      void mutate(getLeadDetailKey(workspace, leadId, preview?.revision));
      void mutate(
        unstable_serialize(getLeadTimelineKey(leadId, workspace.networkId)),
      );
      void mutate(
        (key) =>
          (typeof key === "string" &&
            key.startsWith("/v1/records/sales_tasks?")) ||
          (Array.isArray(key) &&
            key[0] === "lead-visits" &&
            key[1] === workspace.identity.userId &&
            key[2] === workspace.networkId &&
            key[3] === workspace.branchId &&
            key[4] === leadId),
        (current: unknown) => current,
        { revalidate: true },
      );
    }
  };
  const setPageView = (value: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", value);
    window.history.replaceState(null, "", url);
    setView(value === "list" ? "list" : "board");
  };
  const canDropLead = (lead: RecordData, targetStageId: string) => {
    const matches = availableTransitions(lead).filter(
      (transition) => String(transition.to_state_id) === String(targetStageId),
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  const dropContext = [
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
  ].join(":");
  const dropContextRef = useRef(dropContext);
  const contextGenerationRef = useRef(0);
  if (dropContextRef.current !== dropContext) {
    dropContextRef.current = dropContext;
    contextGenerationRef.current += 1;
  }
  const dropAliveRef = useRef(true);
  useEffect(() => {
    dropAliveRef.current = true;
    return () => {
      dropAliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    setDropBusy(false);
    setDropNotice(undefined);
  }, [dropContext]);
  const handleLeadDrop = async (
    lead: RecordData,
    transition: LeadBoardTransition,
  ) => {
    if (transitionNeedsReason(transition)) {
      openTransition(lead, transition);
      return;
    }
    const request: Draft = {
      networkId: workspace.networkId,
      leadId: String(lead.recordID),
      stateId: String(transition.to_state_id),
      actionCode: String(transition.action_code ?? ""),
      expectedRevision: lead.revision,
    };
    const scope: IntentScope = {
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: "WF-03",
    };
    const requestContext = dropContext;
    const requestGeneration = contextGenerationRef.current;
    const currentRequest = () =>
      dropAliveRef.current &&
      dropContextRef.current === requestContext &&
      contextGenerationRef.current === requestGeneration;
    let wasUnknown = false;
    let operation;
    try {
      const saved = readIntent(sessionStorage, scope);
      wasUnknown = saved?.state === "unknown";
      operation = prepareIntent(scope, request, saved);
      persistIntent(sessionStorage, operation);
    } catch (failure) {
      setDropNotice({
        kind: "error",
        text:
          failure instanceof Error
            ? failure.message
            : "Не удалось подготовить переход",
      });
      return;
    }
    setDropBusy(true);
    setDropNotice(undefined);
    try {
      const outcome = await executeAction(
        "WF-03",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (outcome?.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил переход. Повторите сохранённый запрос.",
        );
      if (!settleIntent(sessionStorage, operation, "clear", currentRequest()))
        return;
      refresh([String(lead.stage_id), String(transition.to_state_id)]);
    } catch (failure) {
      if (!currentRequest()) return;
      if (retainsUnresolvedIntent(failure, wasUnknown)) {
        setDropNotice({
          kind: "unknown",
          text: "Результат перехода неизвестен. Повторите сохранённый запрос без изменения данных.",
          request: operation.request,
        });
      } else {
        try {
          if (
            !settleIntent(
              sessionStorage,
              operation,
              "rejected",
              currentRequest(),
            )
          )
            return;
        } catch {
          // Keep the visible server error when local storage is unavailable.
        }
        setDropNotice({
          kind: "error",
          text:
            failure instanceof Error ? failure.message : "Переход не выполнен",
        });
      }
    } finally {
      if (currentRequest()) setDropBusy(false);
    }
  };
  let leadContent: ReactNode;
  if (configuration.stages.error)
    leadContent = (
      <ErrorState
        error={configuration.stages.error.message}
        onRetry={() => void configuration.stages.mutate()}
      />
    );
  else if (
    !configuration.stages.data ||
    filters.pipeline !== settledFilters.pipeline
  )
    leadContent = <LoadingState label="Загрузка этапов воронки" />;
  else if (!stages.length)
    leadContent = (
      <EmptyState
        title="Нет активных этапов"
        description="Настройте этапы сделок в справочниках."
      />
    );
  else
    leadContent =
      view === "board" ? (
        <LeadBoardData
          stages={stages}
          filters={settledFilters}
          canDropLead={canDropLead}
          onDrop={handleLeadDrop}
          onSelect={openLead}
          timeZone={workspace.timeZone}
          cardPreferences={cardPreferences}
          disabled={dropBusy}
          refreshSignal={leadRefresh}
          polling={polling}
        />
      ) : (
        <LeadListView
          filters={settledFilters}
          immediateFilters={filters}
          stages={stages}
          onSelect={openLead}
          onClientOpen={(id) =>
            setSelectedClient({ id, leadScope: requestedLeadId })
          }
          refreshSignal={leadRefresh}
          polling={polling}
        />
      );
  return (
    <div
      ref={boardRef}
      data-view={view}
      inert={Boolean(requestedLeadId && panelContainer)}
      className="leads-page flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden [contain:layout_paint] [&_.page-header]:mb-0"
    >
      <div className="shrink-0">
        <PageHeader title="Сделки">
          <div className="flex flex-wrap items-center gap-2">
            {workspace.schema.permissions.actions.includes("WF-24") ? (
              <Button variant="ghost" size="sm" asChild>
                <Link href="/settings/leads">Настроить воронку</Link>
              </Button>
            ) : null}
            <LeadCardSettingsButton onClick={() => setCardSettingsOpen(true)} />
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={view}
              onValueChange={(value) => {
                if (value) setPageView(value);
              }}
              aria-label="Представление сделок"
            >
              <ToggleGroupItem value="board">
                <Rows3 data-icon="inline-start" />
                Канбан
              </ToggleGroupItem>
              <ToggleGroupItem value="list">
                <List data-icon="inline-start" />
                Список
              </ToggleGroupItem>
            </ToggleGroup>
            {workspace.schema.permissions.actions.includes("WF-02") ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  openCommand(
                    "WF-02",
                    allStages.some((stage) => Boolean(stage.pipeline_code))
                      ? { pipelineCode: filters.pipeline }
                      : {},
                  )
                }
              >
                <Plus data-icon="inline-start" />
                Новая сделка
              </Button>
            ) : null}
          </div>
        </PageHeader>
      </div>
      <div className="mt-2 mb-3 min-w-0 shrink-0 [&_.filter-bar]:mb-0 [&_.filter-bar]:gap-2 [&_.filter-fields]:gap-2">
        <FilterBar
          compact
          fields={filterFields}
          value={filters}
          onChange={(next) =>
            setFilters({
              q: next.q ?? "",
              branch: next.branch ?? "",
              owner: next.owner ?? "",
              pipeline: next.pipeline || "default",
            })
          }
        />
      </div>
      {stageOptions.error ? (
        <Alert className="mb-3 shrink-0">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Не удалось загрузить доступные переходы.
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void stageOptions.mutate()}
            >
              Повторить
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {dropNotice ? (
        <Alert
          variant={dropNotice.kind === "error" ? "destructive" : "default"}
          className="my-3 shrink-0"
        >
          <AlertTitle>
            {dropNotice.kind === "unknown"
              ? "Нужна проверка"
              : "Переход не выполнен"}
          </AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{dropNotice.text}</span>
            {dropNotice.kind === "unknown" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openCommand("WF-03", dropNotice.request ?? {})}
              >
                <RotateCcw data-icon="inline-start" />
                Повторить запрос
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {showCollection ? (
        <SWRConfig
          value={{ revalidateOnFocus: polling, revalidateOnReconnect: polling }}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {leadContent}
          </div>
        </SWRConfig>
      ) : null}
      {requestedLeadId && panelContainer ? (
        <LeadDetail
          leadId={requestedLeadId}
          preview={preview}
          portalContainer={panelContainer}
          stages={allStages}
          availableTransitions={availableTransitions}
          onClose={closeLead}
          onReturnFocus={returnToBoardFocus}
          onCommand={openCommand}
        />
      ) : null}
      {selectedClient && selectedClient.leadScope === requestedLeadId ? (
        <CalendarClientDetail
          key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}:${selectedClient.id}`}
          clientId={selectedClient.id}
          onClose={() => setSelectedClient(undefined)}
        />
      ) : null}
      <LeadCardSettingsDrawer
        open={cardSettingsOpen}
        onOpenChange={setCardSettingsOpen}
        preferences={cardPreferences}
        onChange={setCardPreferences}
      />
      {command && command.leadScope === requestedLeadId ? (
        <CommandDialog
          code={command.code}
          open
          initial={command.initial}
          onOpenChange={(open) => {
            if (!open) setCommand(undefined);
          }}
          onSuccess={refresh}
        />
      ) : null}
    </div>
  );
}

export function SalesPage() {
  const tabsId = useId();
  const { mutate } = useSWRConfig();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { networkId, branchId, schema } = useWorkspace();
  const readableModules = schema.permissions.readableModules;
  const canRead = (module: string) =>
    !readableModules || readableModules.includes(module);
  const canReadSales = canRead(salesDefinition.module);
  const canReadDebts = canRead(lists.debts.module);
  const requestedTab = params.get("tab");
  const selectedTab =
    requestedTab === "debts" && canReadDebts
      ? "debts"
      : canReadSales
        ? "sales"
        : canReadDebts
          ? "debts"
          : "sales";
  const definition = selectedTab === "debts" ? lists.debts : salesDefinition;
  const tabPanelId = `${tabsId}-panel`;
  const setTab = (value: string) => {
    if (value === "debts" ? !canReadDebts : !canReadSales) return;
    const next = new URLSearchParams(params.toString());
    if (value === "debts") next.set("tab", "debts");
    else next.delete("tab");
    for (const key of [
      "q",
      "status",
      "from",
      "to",
      "offset",
      "limit",
      "sort",
      "direction",
    ])
      next.delete(key);
    router.push(`${pathname}${next.size ? `?${next.toString()}` : ""}`, {
      scroll: false,
    });
  };
  useEffect(() => {
    if (!canReadSales && !canReadDebts) return;
    const requestedValue = requestedTab === "debts" ? "debts" : "sales";
    if (requestedValue === selectedTab) return;
    const next = new URLSearchParams(params.toString());
    if (selectedTab === "debts") next.set("tab", "debts");
    else next.delete("tab");
    for (const key of [
      "q",
      "status",
      "from",
      "to",
      "offset",
      "limit",
      "sort",
      "direction",
    ])
      next.delete(key);
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ""}`, {
      scroll: false,
    });
  }, [
    canReadDebts,
    canReadSales,
    params,
    pathname,
    requestedTab,
    router,
    selectedTab,
  ]);
  return (
    <RecordList
      key={`${networkId}:${branchId}`}
      definition={definition}
      onActionSuccess={
        selectedTab === "debts"
          ? () => {
              void mutate(financeSummaryPath(networkId, branchId));
              void mutate(cashSummaryPath(networkId, branchId));
              void mutate(
                (key) =>
                  typeof key === "string" &&
                  key.startsWith("/v1/finance/debtors?"),
              );
            }
          : undefined
      }
      tabPanel={{
        id: tabPanelId,
        labelledBy: `${tabsId}-${selectedTab}`,
      }}
    >
      {canReadSales || canReadDebts ? (
        <Tabs value={selectedTab} onValueChange={setTab}>
          <TabsList aria-label="Раздел продаж">
            {canReadSales ? (
              <TabsTrigger
                value="sales"
                id={`${tabsId}-sales`}
                aria-controls={selectedTab === "sales" ? tabPanelId : undefined}
              >
                Продажи
              </TabsTrigger>
            ) : null}
            {canReadDebts ? (
              <TabsTrigger
                value="debts"
                id={`${tabsId}-debts`}
                aria-controls={selectedTab === "debts" ? tabPanelId : undefined}
              >
                Долги
              </TabsTrigger>
            ) : null}
          </TabsList>
        </Tabs>
      ) : null}
      {selectedTab === "debts" ? (
        <div className="flex flex-col gap-4">
          <DebtOverview />
          <DebtorsOverview key={`${networkId}:${branchId}`} />
        </div>
      ) : null}
    </RecordList>
  );
}
