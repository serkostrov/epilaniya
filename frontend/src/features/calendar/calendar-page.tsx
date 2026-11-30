"use client";
import { calendarSourceEmployeeCandidates } from "./calendar-source-identity";
import {
  calendarSourceVisits,
  calendarSourcesForScope,
  loadCalendarSources,
  type CalendarSourceRequest,
} from "./calendar-source-loader";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import useSWR from "swr";
import { Temporal } from "@js-temporal/polyfill";
import {
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
} from "lucide-react";
import { api, fetcher, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { CursorRecordPage, RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { MasterSchedulePage } from "./master-schedule-page";
import { isMasterScheduleOnly } from "./master-schedule-access";
import {
  FilterControl,
  type FilterField,
} from "@/components/shared/filter-bar";
import { LoadingState, ErrorState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CalendarBoard,
  type CalendarArchiveVisit,
  type CalendarSlot,
} from "./calendar-board";
import { type BranchEmployee, type BranchResource } from "./branch-calendar";
import { CalendarScaleControl, useCalendarScale } from "./calendar-scale";
import {
  EmployeeScheduleActions,
  type EmployeeScheduleAction,
} from "./employee-schedule-actions";
import {
  LegacyVisitDetail,
  effectiveLegacyServiceSummary,
} from "./legacy-visits-archive";
import {
  effectiveLegacyValues,
  matchesLegacySelection,
} from "./legacy-visit-correction";
import { selectedSourceStatus } from "./legacy-status-model";
import { CalendarBranchFilter } from "./calendar-branch-filter";
import { CalendarEntityFilter } from "./calendar-entity-filter";
import {
  calendarArchiveWithoutLinkedEmployee,
  calendarVisitsWithSourceEmployee,
  calendarEmployeeFilterOptions,
  calendarIncompleteVisitBlocksSlot,
  calendarLegacyEmployeeFilterOptions,
  calendarResourceFilterOptions,
  calendarSlotInsideWork,
  calendarWorkingEmployeeIds,
  filterCalendarLegacyVisits,
} from "./calendar-entity-filter-model";
import { CalendarClientDetail } from "./calendar-client-detail";
import { CalendarDayFinance, type SaleKind } from "./calendar-day-finance";
import { employeeScheduleHref } from "./employee-schedule-link";
import { intervalWorkflow } from "@/features/work-intervals/model";
import { CalendarLegacyResolver } from "./calendar-legacy-resolver";
import {
  calendarVisitsScope,
  loadCalendarVisits,
  type CalendarVisitsRequest,
  type CalendarVisitsSnapshot,
} from "./calendar-visits-loader";
import dynamic from "next/dynamic";
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);
import { RecordDetail } from "@/features/records/record-detail";
import {
  calendarClientIds,
  calendarEmployeeIds,
  calendarVisitEntries,
  visitReferenceId,
  visitPersonLabel,
} from "./calendar-visit-model";

import {
  calendarReferenceScope,
  loadCalendarReferenceLabels,
} from "./calendar-clients-loader";
import {
  calendarClientPhonesForScope,
  canReadCalendarClientPhones,
  loadCalendarClientPhones,
} from "./calendar-client-phones-loader";
import { CalendarRescheduleMode } from "./calendar-reschedule-ui";
import {
  confirmedRescheduleDuration,
  rescheduleDestination,
  reschedulePreviewConflict,
  validateRescheduleRecord,
  type RescheduleContext,
  type RescheduleDestination,
} from "./calendar-reschedule-model";

const ARCHIVE_PAGE_SIZE = 500;
const ARCHIVE_MAX_SCANS = 4;

type ArchivePeriod = {
  scope: string;
  records: RecordData[];
  total: number;
};

class ArchiveListChanged extends Error {}

function isUpcomingLegacyVisit(record: RecordData, today: string) {
  const { startsAtLocal, status } = effectiveLegacyValues(record);
  const code = selectedSourceStatus(status)?.code ?? status;
  return (
    record.module === "legacy_visits" &&
    !record.visit_id &&
    startsAtLocal.slice(0, 10) >= today &&
    (code === "booked" || code === "confirmed" || code === "arrived")
  );
}

/** A cursor is scoped by the server, but each HTTP page has its own snapshot. */
export async function loadCalendarArchivePeriod(
  scope: string,
  fetchPage: (path: string) => Promise<CursorRecordPage>,
): Promise<ArchivePeriod> {
  const parts: unknown = JSON.parse(scope);
  if (
    !Array.isArray(parts) ||
    parts.length !== 5 ||
    parts.some((part) => typeof part !== "string" || !part) ||
    parts[3] >= parts[4]
  )
    throw new Error("Некорректная область загрузки записей");
  const [, networkId, branchId, from, to] = parts as string[];

  const scan = async () => {
    const records: RecordData[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await fetchPage(
        recordPath("legacy_visits", networkId, {
          "from.visit_date_local": from,
          "to.visit_date_local": to,
          "filter.branch_id": branchId,
          sort: "starts_at_local",
          pagination: "cursor",
          limit: ARCHIVE_PAGE_SIZE,
          cursor,
        }),
      );
      if (
        !Array.isArray(page.records) ||
        page.records.length > ARCHIVE_PAGE_SIZE ||
        typeof page.hasMore !== "boolean" ||
        (page.hasMore &&
          (page.records.length !== ARCHIVE_PAGE_SIZE ||
            typeof page.nextCursor !== "string" ||
            !page.nextCursor)) ||
        (!page.hasMore && page.nextCursor !== null)
      )
        throw new Error("Сервер вернул некорректную страницу записей");
      for (const record of page.records) {
        const day = effectiveLegacyValues(record).startsAtLocal.slice(0, 10);
        if (
          String(record.network_id) !== networkId ||
          String(record.branch_id) !== branchId ||
          day < from ||
          day >= to ||
          !Number.isSafeInteger(record.revision) ||
          !record.recordID
        )
          throw new Error("Сервер вернул запись вне выбранного периода");
        if (seenIds.has(record.recordID)) throw new ArchiveListChanged();
        seenIds.add(record.recordID);
        records.push(record);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor) {
        if (seenCursors.has(cursor)) throw new ArchiveListChanged();
        seenCursors.add(cursor);
      }
    } while (cursor);
    return records;
  };

  let previous: RecordData[] | undefined;
  for (let attempt = 0; attempt < ARCHIVE_MAX_SCANS; attempt++) {
    let current: RecordData[];
    try {
      current = await scan();
    } catch (error) {
      if (!(error instanceof ArchiveListChanged)) throw error;
      previous = undefined;
      continue;
    }
    const prior = previous;
    if (
      prior &&
      prior.length === current.length &&
      current.every(
        (record, index) =>
          record.recordID === prior[index].recordID &&
          record.revision === prior[index].revision,
      )
    )
      return { scope, records: current, total: current.length };
    previous = current;
  }
  throw new Error(
    "Состав записей меняется во время загрузки. Повторите запрос.",
  );
}

export function CalendarPage() {
  const { schema } = useWorkspace();
  return isMasterScheduleOnly(schema) ? (
    <MasterSchedulePage />
  ) : (
    <FullCalendarPage />
  );
}

function FullCalendarPage() {
  const {
    identity,
    networkId,
    branchId,
    setBranchId,
    branches,
    timeZone,
    schema,
  } = useWorkspace();
  const [scaleMinutes] = useCalendarScale();
  const calendarBranchId = branches.some(
    (branch) => branch.recordID === branchId,
  )
    ? branchId
    : (branches[0]?.recordID ?? "");
  const calendarTimeZone = String(
    branches.find((branch) => branch.recordID === calendarBranchId)?.timezone ??
      timeZone,
  );
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    calendarBranchId,
    schema.actor,
    schema.permissions,
    calendarTimeZone,
    branches.map((branch) => branch.recordID).sort(),
    schema.workflows.find((workflow) => workflow.code === "WF-05")?.inputSchema,
    schema.workflows.find((workflow) => workflow.code === "WF-04")?.inputSchema,
  ]);
  const params = useSearchParams(),
    router = useRouter(),
    path = usePathname();
  const today = Temporal.Now.plainDateISO(calendarTimeZone).toString();
  let initialDate = today;
  try {
    if (params.get("date"))
      initialDate = Temporal.PlainDate.from(params.get("date")!).toString();
  } catch {
    /* Invalid URL date falls back to today. */
  }
  const [date, setDate] = useState(initialDate);
  const [view, setView] = useState<"day" | "week" | "list">(
    ["day", "week", "list"].includes(params.get("view") ?? "")
      ? (params.get("view") as "day" | "week" | "list")
      : "day",
  );
  const [storedFilters, setFilters] = useState<{
    scope: string;
    kind: "employee" | "resource";
    employee: string;
    employeeLabel?: string;
    legacyEmployee: string;
    resource: string;
  }>({
    scope,
    kind: "employee",
    employee: "",
    legacyEmployee: "",
    resource: "",
  });
  const filters =
    storedFilters.scope === scope
      ? storedFilters
      : {
          scope,
          kind: "employee" as const,
          employee: "",
          legacyEmployee: "",
          resource: "",
        };
  const [initial, setInitial] = useState<{
    scope: string;
    values: Record<string, unknown>;
  }>();
  const [scheduleAction, setScheduleAction] = useState<{
    scope: string;
    employeeId: string;
    date: string;
    action: EmployeeScheduleAction;
  }>();
  const [action, setAction] = useState("WF-04");
  const [financeRevision, setFinanceRevision] = useState(0);
  const [selected, setSelected] = useState<{
    scope: string;
    record: RecordData;
  }>();
  const [moving, setMoving] = useState<{
    scope: string;
    record: RecordData;
    scene: {
      date: string;
      view: "day" | "week" | "list";
      filters: typeof storedFilters;
      visitsScope: string;
    };
  }>();
  const [moveDestination, setMoveDestination] =
    useState<RescheduleDestination>();
  const [moveHover, setMoveHover] = useState<CalendarSlot>();
  const [moveLocked, setMoveLocked] = useState(false);
  const [moveResources, setMoveResources] = useState<string[]>([]);
  const [moveServiceSummary, setMoveServiceSummary] = useState("");
  const [moveError, setMoveError] = useState("");
  const currentMove = moving?.scope === scope ? moving : undefined;
  const moveWorkflow = schema.workflows.find(
    (workflow) => workflow.code === "WF-05",
  );
  const moveContext: RescheduleContext | undefined =
    currentMove && moveWorkflow
      ? {
          userId: identity.userId,
          networkId,
          branchId: calendarBranchId,
          timeZone: calendarTimeZone,
          allowedBranchIds: branches.map((branch) => branch.recordID),
          actions: schema.permissions.actions,
          schema: moveWorkflow.inputSchema,
          record: currentMove.record,
        }
      : undefined;
  const moveScope = JSON.stringify([
    scope,
    currentMove?.record.recordID,
    Boolean(moveWorkflow),
  ]);
  const [selectedArchive, setSelectedArchive] = useState<{
    scope: string;
    record: RecordData;
  }>();
  const selectedArchiveRef = useRef(selectedArchive);
  selectedArchiveRef.current = selectedArchive;
  const [selectedClient, setSelectedClient] = useState<{
    scope: string;
    id: string;
  }>();
  useEffect(() => {
    setFilters({
      scope,
      kind: "employee",
      employee: "",
      legacyEmployee: "",
      resource: "",
    });
    setInitial(undefined);
    setScheduleAction(undefined);
    setSelected(undefined);
    setSelectedArchive(undefined);
    setSelectedClient(undefined);
    setMoving(undefined);
    setMoveDestination(undefined);
    setMoveHover(undefined);
    setMoveLocked(false);
    setMoveResources([]);
    setMoveError("");
    setMoveServiceSummary("");
  }, [scope]);
  const current = Temporal.PlainDate.from(date),
    start =
      view === "week"
        ? current.subtract({ days: current.dayOfWeek - 1 })
        : current;
  const end = start.add({ days: view === "week" ? 7 : 1 });
  const upcomingStart = start.toString() < today ? today : start.toString();
  const archiveScope = JSON.stringify([
    identity.userId,
    networkId,
    calendarBranchId,
    upcomingStart,
    end.toString(),
  ]);
  const canCreate = schema.permissions.actions.includes("WF-04");
  const canCreateEmployeeWork = Boolean(
    intervalWorkflow(schema) &&
    (!schema.permissions.readableModules ||
      ["employee_branches", "employees"].every((handle) =>
        schema.permissions.readableModules?.includes(handle),
      )),
  );
  const canAdminSchedules = Boolean(
    calendarBranchId &&
    branches.some((branch) => branch.recordID === calendarBranchId) &&
    canCreateEmployeeWork &&
    schema.permissions.operations?.includes("work_interval") &&
    schema.modules.some((module) => module.handle === "work_intervals") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("work_intervals")),
  );
  const canReadArchive = Boolean(
    schema.modules.some((module) => module.handle === "legacy_visits") &&
    schema.permissions.readableModules?.includes("legacy_visits"),
  );
  const readUpcoming = canReadArchive && upcomingStart < end.toString();
  const canShowArchive = readUpcoming && !filters.resource;
  const canReadVisits = Boolean(
    schema.modules.some((module) => module.handle === "visits") &&
    (schema.permissions.readableModules?.includes("visits") ?? true),
  );
  const archiveAccessScope = JSON.stringify([scope, branchId, canReadArchive]);
  const visitsRequest: CalendarVisitsRequest = {
    userId: identity.userId,
    networkId,
    branchId: calendarBranchId,
    employeeId: filters.employee,
    resourceId: filters.resource,
    from: start.toZonedDateTime(calendarTimeZone).toInstant().toString(),
    to: end.toZonedDateTime(calendarTimeZone).toInstant().toString(),
    timeZone: calendarTimeZone,
    actorBranches: schema.actor.branches,
    actorRoles: schema.actor.roles,
    actorEmployeeId: schema.actor.employeeId,
    actorSuperuser: schema.actor.superuser,
    readableModules: schema.permissions.readableModules,
  };
  const visitsScope = calendarVisitsScope(visitsRequest);
  const unfilteredVisitsRequest: CalendarVisitsRequest = {
    ...visitsRequest,
    employeeId: "",
    resourceId: "",
  };
  const unfilteredVisitsScope = calendarVisitsScope(unfilteredVisitsRequest);
  const hasVisitFilter = Boolean(filters.employee || filters.resource);
  const archiveSelectionScope = JSON.stringify([
    archiveAccessScope,
    archiveScope,
    visitsScope,
    canReadVisits,
  ]);
  const archiveResolver = useRef<CalendarLegacyResolver | undefined>(undefined);
  const [archiveResolution, setArchiveResolution] = useState<{
    scope: string;
    record: RecordData;
    error?: string;
  }>();
  useLayoutEffect(() => {
    const resolver = new CalendarLegacyResolver(
      { networkId, branchId: calendarBranchId, canReadArchive, canReadVisits },
      api<RecordData>,
    );
    archiveResolver.current = resolver;
    setArchiveResolution(undefined);
    setSelectedArchive(undefined);
    return () => {
      resolver.stop();
      if (archiveResolver.current === resolver)
        archiveResolver.current = undefined;
    };
  }, [
    archiveSelectionScope,
    networkId,
    calendarBranchId,
    canReadArchive,
    canReadVisits,
  ]);
  const cancelArchiveResolution = () => {
    archiveResolver.current?.cancel();
    setArchiveResolution(undefined);
  };
  const allVisits = useSWR<CalendarVisitsSnapshot>(
    calendarBranchId
      ? (["calendar-visits", unfilteredVisitsRequest] as const)
      : null,
    ([, request]: readonly [string, CalendarVisitsRequest]) =>
      loadCalendarVisits(request),
    {
      refreshInterval: 3000,
      dedupingInterval: 2500,
      keepPreviousData: false,
    },
  );
  const filteredVisits = useSWR<CalendarVisitsSnapshot>(
    calendarBranchId && hasVisitFilter
      ? (["calendar-visits", visitsRequest] as const)
      : null,
    ([, request]: readonly [string, CalendarVisitsRequest]) =>
      loadCalendarVisits(request),
    {
      refreshInterval: 3000,
      dedupingInterval: 2500,
      keepPreviousData: false,
    },
  );
  const visits = hasVisitFilter ? filteredVisits : allVisits;
  const currentVisits =
    visits.data?.scope === visitsScope ? visits.data : undefined;
  const currentAllVisits =
    allVisits.data?.scope === unfilteredVisitsScope
      ? allVisits.data
      : undefined;
  const refreshVisits = () => {
    void visits.mutate();
    if (hasVisitFilter) void allVisits.mutate();
    void referencedSources.mutate();
  };
  const resources = useSWR<RecordPage>(
    calendarBranchId
      ? ([
          scope,
          recordPath("resources", networkId, {
            "filter.branch_id": calendarBranchId,
            limit: 500,
          }),
        ] as const)
      : null,
    ([, path]: readonly [string, string]) => fetcher(path),
  );
  const employees = useSWR<RecordPage>(
    [
      scope,
      recordPath("employees", networkId, {
        "filter.status": "active",
        limit: 500,
      }),
    ] as const,
    ([, path]: readonly [string, string]) => fetcher(path),
  );
  const canReadAssignments = Boolean(
    schema.modules.some((module) => module.handle === "employee_branches") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("employee_branches")),
  );
  const assignments = useSWR<RecordPage>(
    calendarBranchId && canReadAssignments
      ? ([
          scope,
          recordPath("employee_branches", networkId, {
            "filter.branch_id": calendarBranchId,
            "filter.active": "true",
            limit: 500,
          }),
        ] as const)
      : null,
    ([, path]: readonly [string, string]) => fetcher(path),
  );
  const canReadWorkIntervals = Boolean(
    schema.modules.some((module) => module.handle === "work_intervals") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("work_intervals")),
  );
  const workIntervalScope = JSON.stringify([
    identity.userId,
    networkId,
    calendarBranchId,
    visitsRequest.from,
    visitsRequest.to,
    schema.actor.roles,
    schema.permissions.readableModules,
  ]);
  const workIntervals = useSWR<RecordPage>(
    calendarBranchId && canReadWorkIntervals
      ? ([
          workIntervalScope,
          recordPath("work_intervals", networkId, {
            "filter.branch_id": calendarBranchId,
            "from.ends_at": visitsRequest.from,
            "to.starts_at": visitsRequest.to,
            limit: 500,
          }),
        ] as const)
      : null,
    async ([, path]: readonly [string, string]) => {
      const page = await fetcher<RecordPage>(path);
      if (page.total > page.records.length)
        throw new Error("График содержит больше 500 интервалов");
      if (
        page.records.some(
          (row) =>
            row.network_id !== networkId || row.branch_id !== calendarBranchId,
        )
      )
        throw new Error("График вне выбранного филиала");
      return page;
    },
    { refreshInterval: 3000, keepPreviousData: false },
  );
  const canReadLookup = (handle: string) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle));
  const positions = useSWR<RecordPage>(
    canReadLookup("positions")
      ? ([scope, recordPath("positions", networkId, { limit: 500 })] as const)
      : null,
    ([, path]: readonly [string, string]) => fetcher(path),
  );
  const resourceTypes = useSWR<RecordPage>(
    canReadLookup("resource_types")
      ? ([
          scope,
          recordPath("resource_types", networkId, { limit: 500 }),
        ] as const)
      : null,
    ([, path]: readonly [string, string]) => fetcher(path),
  );
  const states = useSWR<RecordPage>(
    [scope, recordPath("lifecycle_states", networkId, { limit: 500 })] as const,
    ([, path]: readonly [string, string]) => fetcher(path),
    { keepPreviousData: false },
  );
  const archive = useSWR<ArchivePeriod & { accessScope: string }>(
    readUpcoming && calendarBranchId
      ? (["calendar-archive", archiveAccessScope, archiveScope] as const)
      : null,
    async ([, accessScope, requestScope]: readonly [
      string,
      string,
      string,
    ]) => ({
      ...(await loadCalendarArchivePeriod(requestScope, (path) =>
        api<CursorRecordPage>(path),
      )),
      accessScope,
    }),
    { keepPreviousData: false, refreshInterval: 15000 },
  );
  const currentArchive =
    readUpcoming &&
    archive.data?.scope === archiveScope &&
    archive.data.accessScope === archiveAccessScope
      ? archive.data
      : undefined;
  const allowedBranchIds = new Set(branches.map((branch) => branch.recordID));
  const scopedAllVisits = (currentAllVisits?.records ?? []).filter(
    (record) =>
      allowedBranchIds.has(String(record.branch_id)) &&
      String(record.branch_id) === calendarBranchId,
  );
  const scopedFilteredVisits = (currentVisits?.records ?? []).filter(
    (record) =>
      allowedBranchIds.has(String(record.branch_id)) &&
      String(record.branch_id) === calendarBranchId,
  );
  const scopedResources = (resources.data?.records ?? []).filter(
    (record) =>
      allowedBranchIds.has(String(record.branch_id)) &&
      String(record.branch_id) === calendarBranchId,
  );
  const representedSources = new Set(
    scopedAllVisits.map((record) =>
      visitReferenceId(record.source_legacy_visit_id),
    ),
  );
  const scopedArchive = (currentArchive?.records ?? []).filter(
    (record) =>
      String(record.branch_id) === calendarBranchId &&
      allowedBranchIds.has(String(record.branch_id)) &&
      isUpcomingLegacyVisit(record, today) &&
      !representedSources.has(record.recordID),
  );
  const sourceRequest: CalendarSourceRequest = {
    userId: identity.userId,
    networkId,
    branchId: calendarBranchId,
    from: visitsRequest.from,
    to: visitsRequest.to,
    timeZone: calendarTimeZone,
    enabled: canReadArchive && !filters.resource,
    visits: scopedAllVisits,
    schema,
  };
  const referencedSources = useSWR(
    canReadArchive && !filters.resource && calendarBranchId && currentAllVisits
      ? (["calendar-source-records", sourceRequest] as const)
      : null,
    ([, request]) => loadCalendarSources(request),
    { keepPreviousData: false, refreshInterval: 15000 },
  );
  const sourceSnapshot = calendarSourcesForScope(
    referencedSources.data,
    sourceRequest,
  );
  const sourceIdentityReady =
    !sourceRequest.enabled ||
    !calendarSourceVisits(sourceRequest).length ||
    Boolean(sourceSnapshot);
  const identityArchive = [
    ...new Map(
      [...scopedArchive, ...(sourceSnapshot?.records ?? [])].map((record) => [
        record.recordID,
        record,
      ]),
    ).values(),
  ];
  const sourceEmployeeCandidates = sourceRequest.enabled
    ? calendarSourceEmployeeCandidates(scopedAllVisits, identityArchive)
    : new Map<string, string>();
  const scopedVisits = calendarVisitsWithSourceEmployee(
    scopedFilteredVisits,
    scopedAllVisits,
    sourceEmployeeCandidates,
    filters.employee,
  );
  const visibleArchive = filterCalendarLegacyVisits(
    scopedArchive,
    filters.legacyEmployee,
    filters.employee,
  );
  const referenceVisits = currentMove
    ? [...scopedVisits, currentMove.record]
    : scopedVisits;
  const clientRequest = {
    userId: identity.userId,
    networkId,
    branchId: calendarBranchId,
    module: "clients" as const,
    ids: calendarClientIds(referenceVisits),
    schema,
  };
  const staffRequest = {
    ...clientRequest,
    module: "employees" as const,
    ids: [
      ...new Set([
        ...calendarEmployeeIds(referenceVisits),
        ...identityArchive.flatMap((record) => {
          const id = visitReferenceId(record.employee_candidate_id);
          return id ? [id] : [];
        }),
      ]),
    ],
  };
  const clients = useSWR(
    calendarBranchId
      ? (["calendar-reference-labels", clientRequest] as const)
      : null,
    ([, request]) => loadCalendarReferenceLabels(request),
    { keepPreviousData: false },
  );
  const referencedStaff = useSWR(
    calendarBranchId
      ? (["calendar-reference-labels", staffRequest] as const)
      : null,
    ([, request]) => loadCalendarReferenceLabels(request),
    { keepPreviousData: false },
  );
  const clientSnapshot =
    clients.data?.scope === calendarReferenceScope(clientRequest)
      ? clients.data
      : undefined;
  const clientLabels = clientSnapshot?.labels ?? {};
  const phoneRequest = {
    ...clientRequest,
    ids: clientSnapshot?.records.map((record) => record.recordID) ?? [],
  };
  const clientPhones = useSWR(
    calendarBranchId &&
      phoneRequest.ids.length &&
      canReadCalendarClientPhones(schema)
      ? (["calendar-client-phones", phoneRequest] as const)
      : null,
    ([, request]) => loadCalendarClientPhones(request),
    { keepPreviousData: false },
  );
  const phoneLabels = calendarClientPhonesForScope(
    clientPhones.data,
    phoneRequest,
  );
  const staffSnapshot =
    referencedStaff.data?.scope === calendarReferenceScope(staffRequest)
      ? referencedStaff.data
      : undefined;
  const displayStaff = [
    ...new Map(
      [
        ...(employees.data?.records ?? []),
        ...(staffSnapshot?.records ?? []),
      ].map((record) => [record.recordID, record]),
    ).values(),
  ];
  const changeDate = (next: string) => {
    if (!next) return;
    try {
      Temporal.PlainDate.from(next);
      setDate(next);
      router.replace(`${path}?date=${next}&view=${view}`, { scroll: false });
    } catch {
      /* Wait for a complete date. */
    }
  };
  const slot = (slot?: CalendarSlot, targetBranchId = calendarBranchId) => {
    if (currentMove) return;
    cancelArchiveResolution();
    const targetZone = String(
      branches.find((branch) => branch.recordID === targetBranchId)?.timezone ??
        calendarTimeZone,
    );
    setAction("WF-04");
    setInitial({
      scope,
      values: {
        ...(targetBranchId ? { branchId: targetBranchId } : {}),
        ...((slot?.employeeId ?? filters.employee) && targetBranchId
          ? { employeeId: slot?.employeeId ?? filters.employee }
          : {}),
        ...(slot
          ? {
              startsAt: Temporal.PlainDateTime.from(`${slot.date}T${slot.time}`)
                .toZonedDateTime(targetZone, { disambiguation: "reject" })
                .toInstant()
                .toString(),
            }
          : {}),
      },
    });
  };
  const openSale = (kind: SaleKind) => {
    if (currentMove) return;
    cancelArchiveResolution();
    setAction("WF-08");
    setInitial({
      scope,
      values: {
        branchId: calendarBranchId,
        items: [
          {
            kind,
            quantity: "1",
            ...(kind === "retail"
              ? { retailItemId: "" }
              : { productTemplateId: "" }),
          },
        ],
      },
    });
  };
  const dateField: FilterField = { id: "date", label: "Дата", type: "date" };
  const error =
    visits.error ??
    allVisits.error ??
    resources.error ??
    employees.error ??
    assignments.error ??
    workIntervals.error ??
    states.error ??
    clients.error ??
    referencedStaff.error ??
    (sourceRequest.enabled ? referencedSources.error : undefined);
  const pageError = error ?? (canShowArchive ? archive.error : undefined);
  const calendarResources: BranchResource[] = scopedResources.map((record) => ({
    id: record.recordID,
    name: recordLabel(record),
    branchId: String(record.branch_id),
  }));
  const employeeById = new Map(
    (employees.data?.records ?? []).map((record) => [record.recordID, record]),
  );
  const fromDay = start.toString();
  const toDay = end.subtract({ days: 1 }).toString();
  const employeeFilterOptions = calendarEmployeeFilterOptions({
    networkId,
    branchId: calendarBranchId,
    fromDay,
    toDay,
    employees: displayStaff,
    archive: identityArchive,
    assignments: assignments.data?.records ?? [],
    positions: positions.data?.records ?? [],
    visits: scopedAllVisits,
  });
  const legacyEmployeeOptions = calendarLegacyEmployeeFilterOptions(
    calendarArchiveWithoutLinkedEmployee(
      scopedArchive,
      scopedAllVisits,
      new Set(employeeFilterOptions.map((option) => option.id)),
      sourceEmployeeCandidates,
    ),
    new Set(employeeFilterOptions.map((option) => option.id)),
  );
  const pendingEmployeeIdentity = Boolean(
    (canShowArchive && !currentArchive) ||
    !staffSnapshot ||
    !sourceIdentityReady,
  );
  const allEmployeeFilterOptions = [
    ...employeeFilterOptions,
    ...legacyEmployeeOptions,
    ...(pendingEmployeeIdentity &&
    filters.employee &&
    "employeeLabel" in filters &&
    filters.employeeLabel &&
    !employeeFilterOptions.some((option) => option.id === filters.employee)
      ? [
          {
            id: filters.employee,
            name: filters.employeeLabel,
            groupId: "selected",
            groupName: "Сотрудники",
          },
        ]
      : []),
  ];
  const resourceFilterOptions = calendarResourceFilterOptions({
    networkId,
    branchId: calendarBranchId,
    resources: scopedResources,
    types: resourceTypes.data?.records ?? [],
  });
  useEffect(() => {
    if (filters.scope !== scope) return;
    if (
      filters.employee &&
      employees.data &&
      assignments.data &&
      currentAllVisits &&
      (!canShowArchive || currentArchive) &&
      staffSnapshot &&
      sourceIdentityReady &&
      !employeeFilterOptions.some((option) => option.id === filters.employee)
    )
      setFilters((current) => ({ ...current, employee: "" }));
    if (
      filters.resource &&
      resources.data &&
      !resourceFilterOptions.some((option) => option.id === filters.resource)
    )
      setFilters((current) => ({ ...current, resource: "" }));
    if (
      filters.legacyEmployee &&
      currentArchive &&
      sourceIdentityReady &&
      !legacyEmployeeOptions.some(
        (option) => option.id === `legacy:${filters.legacyEmployee}`,
      )
    )
      setFilters((current) => ({ ...current, legacyEmployee: "" }));
  }, [
    scope,
    filters.scope,
    filters.employee,
    filters.legacyEmployee,
    filters.resource,
    employees.data,
    assignments.data,
    currentAllVisits,
    resources.data,
    employeeFilterOptions,
    legacyEmployeeOptions,
    resourceFilterOptions,
    currentArchive,
    canReadArchive,
    staffSnapshot,
    canShowArchive,
    sourceIdentityReady,
  ]);
  const bookableIds = new Set(
    (assignments.data?.records ?? [])
      .filter(
        (assignment) =>
          assignment.network_id === networkId &&
          assignment.branch_id === calendarBranchId &&
          assignment.can_receive_visits === true &&
          (assignment.active === true || assignment.active === "true") &&
          String(assignment.valid_from) <= toDay &&
          (!assignment.valid_to || String(assignment.valid_to) >= fromDay),
      )
      .map((assignment) => String(assignment.employee_id)),
  );
  const workRows = workIntervals.error
    ? []
    : (workIntervals.data?.records ?? []);
  const workingIds = calendarWorkingEmployeeIds(
    workRows,
    networkId,
    calendarBranchId,
    visitsRequest.from,
    visitsRequest.to,
  );
  const visitLinkedIds = new Set([
    ...scopedAllVisits.flatMap((visit) => {
      const id = visitReferenceId(visit.employee_id);
      return id ? [id] : [];
    }),
    ...sourceEmployeeCandidates.values(),
  ]);
  const archiveLinkedIds = new Set(
    (canShowArchive ? visibleArchive : []).flatMap((record) => {
      const id = visitReferenceId(record.employee_candidate_id);
      return id ? [id] : [];
    }),
  );
  const calendarEmployees: BranchEmployee[] = employeeFilterOptions
    .filter(
      (option) =>
        ((bookableIds.has(option.id) && workingIds.has(option.id)) ||
          visitLinkedIds.has(option.id) ||
          archiveLinkedIds.has(option.id)) &&
        (!filters.employee || filters.employee === option.id) &&
        !filters.legacyEmployee,
    )
    .map((option) => ({
      id: option.id,
      name: option.name,
      branchId: calendarBranchId,
    }));
  const seenEmployees = new Set<string>();
  const uniqueEmployees = calendarEmployees
    .filter((employee) => {
      const key = `${employee.branchId}:${employee.id}`;
      if (seenEmployees.has(key)) return false;
      seenEmployees.add(key);
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const canCreateCalendarSlot = (candidate: CalendarSlot) => {
    if (
      !canCreate ||
      !candidate.employeeId ||
      !currentAllVisits ||
      workIntervals.error ||
      !workIntervals.data ||
      !states.data ||
      !assignments.data ||
      filters.legacyEmployee ||
      candidate.date < fromDay ||
      candidate.date > toDay
    )
      return false;
    if (
      !assignments.data.records.some(
        (assignment) =>
          assignment.network_id === networkId &&
          assignment.branch_id === calendarBranchId &&
          assignment.employee_id === candidate.employeeId &&
          (assignment.active === true || assignment.active === "true") &&
          assignment.can_receive_visits === true &&
          String(assignment.valid_from) <= candidate.date &&
          (!assignment.valid_to ||
            String(assignment.valid_to) >= candidate.date),
      )
    )
      return false;
    try {
      const startAt = Temporal.PlainDateTime.from(
        `${candidate.date}T${candidate.time}`,
      )
        .toZonedDateTime(calendarTimeZone, { disambiguation: "reject" })
        .toInstant()
        .toString();
      return (
        calendarSlotInsideWork(
          workRows,
          networkId,
          calendarBranchId,
          candidate.employeeId,
          startAt,
        ) &&
        !calendarIncompleteVisitBlocksSlot(
          currentAllVisits.records,
          states.data.records,
          calendarBranchId,
          candidate.employeeId,
          startAt,
          calendarTimeZone,
        )
      );
    } catch {
      return false;
    }
  };
  const beginReschedule = (record: RecordData) => {
    if (currentMove || !moveWorkflow) return;
    const context: RescheduleContext = {
      userId: identity.userId,
      networkId,
      branchId: calendarBranchId,
      timeZone: calendarTimeZone,
      allowedBranchIds: [...allowedBranchIds],
      actions: schema.permissions.actions,
      schema: moveWorkflow.inputSchema,
      record,
    };
    try {
      validateRescheduleRecord(record, context);
    } catch (error) {
      setMoveError(
        error instanceof Error ? error.message : "Перенос недоступен",
      );
      return;
    }
    cancelArchiveResolution();
    setSelected(undefined);
    setSelectedArchive(undefined);
    setSelectedClient(undefined);
    setInitial(undefined);
    setMoving({ scope, record, scene: { date, view, filters, visitsScope } });
    setMoveDestination(undefined);
    setMoveHover(undefined);
    setMoveLocked(false);
    setMoveResources([]);
    setMoveServiceSummary("");
    setMoveError("");
    setFilters({
      scope,
      kind: "employee",
      employee: "",
      legacyEmployee: "",
      resource: "",
    });
    setView("day");
    router.replace(`${path}?date=${date}&view=day`, { scroll: false });
  };
  const returnFromMove = (record?: RecordData) => {
    if (!currentMove) return;
    const scene = currentMove.scene;
    setDate(scene.date);
    setView(scene.view);
    setFilters(scene.filters);
    router.replace(`${path}?date=${scene.date}&view=${scene.view}`, {
      scroll: false,
    });
    setSelected({
      scope: scene.visitsScope,
      record: record ?? currentMove.record,
    });
    setMoving(undefined);
    setMoveHover(undefined);
    setMoveDestination(undefined);
    setMoveError("");
  };
  const chooseMoveSlot = (slot: CalendarSlot) => {
    if (!moveContext || moveLocked) return;
    try {
      const destination = rescheduleDestination(
        slot,
        calendarTimeZone,
        confirmedRescheduleDuration(moveContext.record)!,
      );
      setMoveDestination(destination);
      setMoveHover(undefined);
      setMoveError("");
      changeDate(slot.date);
    } catch (error) {
      setMoveError(
        error instanceof Error ? error.message : "Выберите точное время",
      );
    }
  };
  let movePreview = moveDestination;
  if (moveHover && moveContext && !moveLocked) {
    try {
      movePreview = rescheduleDestination(
        moveHover,
        calendarTimeZone,
        confirmedRescheduleDuration(moveContext.record)!,
      );
    } catch {
      movePreview = undefined;
    }
  }
  // A confirmed visit may cross midnight. Read the whole visible period plus the
  // next day independently so no preview infers freedom from a partial calendar.
  const moveReadRequest = {
    ...visitsRequest,
    employeeId: "",
    resourceId: "",
    to: end
      .add({ days: 1 })
      .toZonedDateTime(calendarTimeZone)
      .toInstant()
      .toString(),
  };
  const moveReadScope = calendarVisitsScope(moveReadRequest);
  const moveVisits = useSWR(
    currentMove && canReadVisits
      ? (["calendar-move-visits", moveReadScope] as const)
      : null,
    () => loadCalendarVisits(moveReadRequest),
    { keepPreviousData: false, refreshInterval: 3000 },
  );
  const moveWorkPath = recordPath("work_intervals", networkId, {
    "filter.branch_id": calendarBranchId,
    "from.ends_at": moveReadRequest.from,
    "to.starts_at": moveReadRequest.to,
    limit: 500,
  });
  const moveWork = useSWR(
    currentMove && canReadWorkIntervals
      ? (["calendar-move-work", scope, moveWorkPath] as const)
      : null,
    async () => {
      const page = await api<RecordPage>(moveWorkPath);
      if (
        page.total !== page.records.length ||
        page.records.some(
          (row) =>
            row.module !== "work_intervals" ||
            row.network_id !== networkId ||
            row.branch_id !== calendarBranchId,
        )
      )
        throw new Error("Не удалось полностью проверить рабочее время");
      return {
        scope: JSON.stringify([scope, moveWorkPath]),
        records: page.records,
      };
    },
    { keepPreviousData: false, refreshInterval: 3000 },
  );
  const moveConflict = (destination: RescheduleDestination | undefined) => {
    if (!destination || !moveContext) return "Выберите время переноса";
    if (moveVisits.error || moveWork.error || assignments.error || states.error)
      return "Не удалось проверить выбранный интервал";
    if (
      moveVisits.data?.scope !== moveReadScope ||
      moveWork.data?.scope !== JSON.stringify([scope, moveWorkPath]) ||
      !assignments.data ||
      !states.data
    )
      return "Проверяем выбранный интервал…";
    if (
      Date.parse(destination.startsAt) < Date.parse(moveReadRequest.from) ||
      Date.parse(destination.endsAt) > Date.parse(moveReadRequest.to)
    )
      return "Выберите дату интервала в календаре";
    return reschedulePreviewConflict({
      record: moveContext.record,
      destination,
      networkId,
      branchId: calendarBranchId,
      visits: moveVisits.data.records,
      work: moveWork.data.records,
      states: states.data.records,
      assignments: assignments.data.records,
      resourceIds: moveResources,
      timeZone: calendarTimeZone,
    });
  };
  const selectedDay = Temporal.PlainDate.from(date);
  const selectedDayFrom = selectedDay
    .toZonedDateTime(calendarTimeZone)
    .toInstant()
    .toString();
  const selectedDayTo = selectedDay
    .add({ days: 1 })
    .toZonedDateTime(calendarTimeZone)
    .toInstant()
    .toString();
  const workingOnSelectedDay = calendarWorkingEmployeeIds(
    workRows,
    networkId,
    calendarBranchId,
    selectedDayFrom,
    selectedDayTo,
  );
  const canOfferBooking = Boolean(
    canCreate &&
    currentAllVisits &&
    !workIntervals.error &&
    workIntervals.data &&
    states.data &&
    assignments.data?.records.some(
      (assignment) =>
        assignment.network_id === networkId &&
        assignment.branch_id === calendarBranchId &&
        workingOnSelectedDay.has(String(assignment.employee_id)) &&
        (assignment.active === true || assignment.active === "true") &&
        assignment.can_receive_visits === true &&
        String(assignment.valid_from) <= date &&
        (!assignment.valid_to || String(assignment.valid_to) >= date),
    ),
  );
  const selectAppointment = (id: string) => {
    if (currentMove) return;
    const record = scopedVisits.find((visit) => visit.recordID === id);
    if (record) {
      cancelArchiveResolution();
      setSelectedArchive(undefined);
      setSelected({ scope: visitsScope, record });
    }
  };
  const { appointments: calendarAppointments, pointVisits } =
    calendarVisitEntries(
      scopedVisits,
      clientLabels,
      displayStaff,
      states.data?.records ?? [],
      calendarTimeZone,
      selectAppointment,
      phoneLabels,
      sourceEmployeeCandidates,
    );
  const calendarArchive: CalendarArchiveVisit[] = canShowArchive
    ? calendarArchiveWithoutLinkedEmployee(
        visibleArchive,
        scopedVisits,
        new Set(uniqueEmployees.map((employee) => employee.id)),
        sourceEmployeeCandidates,
      ).map((record) => {
        const effective = effectiveLegacyValues(record);
        return {
          id: record.recordID,
          startsAtLocal: effective.startsAtLocal,
          employeeName: effective.employeeName.trim() || "Без специалиста",
          employeeCandidateId:
            visitReferenceId(record.employee_candidate_id) ?? null,
          title: effective.clientName || "Клиент",
          service: effectiveLegacyServiceSummary(record),
          status: effective.status,
        };
      })
    : [];
  const openArchive = async (record: RecordData) => {
    if (currentMove) return;
    const resolver = archiveResolver.current;
    if (!resolver || !canReadArchive) return;
    setSelected(undefined);
    setSelectedArchive(undefined);
    setSelectedClient(undefined);
    setInitial(undefined);
    setArchiveResolution({ scope: archiveSelectionScope, record });
    const result = await resolver.resolve(record.recordID, record.revision);
    if (result.kind === "ignored" || archiveResolver.current !== resolver)
      return;
    if (result.kind === "error") {
      setArchiveResolution({
        scope: archiveSelectionScope,
        record,
        error: result.message,
      });
      return;
    }
    setArchiveResolution(undefined);
    if (result.kind === "visit") {
      setSelected({ scope: visitsScope, record: result.record });
      refreshVisits();
      void archive.mutate();
    } else if (isUpcomingLegacyVisit(result.record, today)) {
      setSelectedArchive({
        scope: archiveSelectionScope,
        record: result.record,
      });
    }
  };
  const openClient = (id: string) => {
    if (currentMove) return;
    cancelArchiveResolution();
    setSelected(undefined);
    setSelectedArchive(undefined);
    setSelectedClient({ scope, id });
  };
  return (
    <div className="calendar-page flex min-w-0 flex-col">
      <div className="calendar-topline">
        <CalendarBranchFilter
          branches={branches}
          branchId={calendarBranchId}
          onChange={setBranchId}
        />
        <CalendarDayFinance
          key={`${scope}:${financeRevision}`}
          branchId={calendarBranchId}
          timeZone={calendarTimeZone}
          onSale={openSale}
        />
      </div>
      <div
        className="calendar-toolbar"
        role="group"
        aria-label="Управление журналом"
      >
        <div className="calendar-period-controls flex items-center gap-1">
          <Button variant="outline" size="sm" onClick={() => changeDate(today)}>
            Сегодня
          </Button>
          <div
            role="group"
            aria-label="Переключение периода"
            className="inline-flex h-9 overflow-hidden rounded-lg border border-border"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="h-full w-9 rounded-none"
              aria-label="Предыдущий период"
              onClick={() =>
                changeDate(
                  current
                    .subtract({ days: view === "week" ? 7 : 1 })
                    .toString(),
                )
              }
            >
              <ChevronLeft />
            </Button>
            <Separator orientation="vertical" />
            <Button
              variant="ghost"
              size="icon-sm"
              className="h-full w-9 rounded-none"
              aria-label="Следующий период"
              onClick={() =>
                changeDate(
                  current.add({ days: view === "week" ? 7 : 1 }).toString(),
                )
              }
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
        <FilterControl
          timeZone={calendarTimeZone}
          field={dateField}
          value={date}
          onChange={(value) => changeDate(value || today)}
          compact
        />
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={view}
          onValueChange={(value) => {
            if (value) {
              setView(value as typeof view);
              router.replace(`${path}?date=${date}&view=${value}`, {
                scroll: false,
              });
            }
          }}
          aria-label="Вид календаря"
        >
          <ToggleGroupItem value="day">День</ToggleGroupItem>
          <ToggleGroupItem value="week">Неделя</ToggleGroupItem>
          <ToggleGroupItem value="list">Список</ToggleGroupItem>
        </ToggleGroup>
        <CalendarEntityFilter
          key={scope}
          employees={allEmployeeFilterOptions}
          resources={resourceFilterOptions}
          selection={{
            kind: filters.kind,
            id:
              filters.kind === "employee"
                ? filters.legacyEmployee
                  ? `legacy:${filters.legacyEmployee}`
                  : filters.employee
                : filters.resource,
          }}
          onChange={({ kind, id }) =>
            setFilters({
              scope,
              kind,
              employee:
                kind === "employee" && !id.startsWith("legacy:") ? id : "",
              employeeLabel:
                kind === "employee"
                  ? allEmployeeFilterOptions.find((option) => option.id === id)
                      ?.name
                  : undefined,
              legacyEmployee:
                kind === "employee" && id.startsWith("legacy:")
                  ? id.slice("legacy:".length)
                  : "",
              resource: kind === "resource" ? id : "",
            })
          }
          loadingEmployees={
            !employees.data ||
            (canReadAssignments && !assignments.data) ||
            !currentAllVisits ||
            (canShowArchive && !currentArchive) ||
            !sourceIdentityReady
          }
          loadingResources={!resources.data}
        />
        <CalendarScaleControl compact />
        {!currentMove && (canCreateEmployeeWork || canOfferBooking) ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Добавить запись"
                title="Добавить запись"
              >
                <CalendarPlus aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuLabel>Добавить</DropdownMenuLabel>
              <DropdownMenuGroup>
                {canCreateEmployeeWork ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      const next = new URLSearchParams({
                        tab: "schedule",
                        branch: calendarBranchId,
                      });
                      if (filters.employee)
                        next.set("employee", filters.employee);
                      router.push(`/employees?${next}`);
                    }}
                  >
                    Добавить сотрудника в расписание
                  </DropdownMenuItem>
                ) : null}
                {canOfferBooking ? (
                  <DropdownMenuItem onSelect={() => slot()}>
                    Добавить запись
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {canShowArchive && archiveResolution?.scope === archiveSelectionScope ? (
        <div className="flex flex-col gap-2">
          {archiveResolution.error ? (
            <ErrorState
              error={archiveResolution.error}
              onRetry={() => void openArchive(archiveResolution.record)}
            />
          ) : (
            <span role="status">Открываем запись…</span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={cancelArchiveResolution}
          >
            Отмена
          </Button>
        </div>
      ) : null}
      {pageError ? (
        <ErrorState
          error={pageError.message}
          onRetry={() => {
            refreshVisits();
            void resources.mutate();
            void employees.mutate();
            void assignments.mutate();
            void workIntervals.mutate();
            void states.mutate();
            void clients.mutate();
            void clientPhones.mutate();
            void referencedStaff.mutate();
            void archive.mutate();
          }}
        />
      ) : visits.isLoading ||
        (Boolean(calendarBranchId) && (!currentVisits || !currentAllVisits)) ||
        (Boolean(calendarBranchId) &&
          ((canShowArchive && !currentArchive) ||
            !staffSnapshot ||
            !sourceIdentityReady)) ? (
        <LoadingState />
      ) : calendarBranchId ? (
        <>
          <CalendarBoard
            key={scope}
            date={date}
            view={view}
            timeZone={calendarTimeZone}
            resources={calendarResources}
            employees={filters.legacyEmployee ? [] : uniqueEmployees}
            employeeNameCandidates={employeeFilterOptions}
            renderEmployeeHeader={
              canAdminSchedules && !currentMove
                ? ({ employeeId, date: employeeDate }) => (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`График сотрудника ${employeeFilterOptions.find((employee) => employee.id === employeeId)?.name ?? ""}, ${employeeDate}`}
                        >
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuGroup>
                          {(
                            [
                              ["edit-day", "Рабочий день и перерывы"],
                              ["add-break", "Добавить перерыв"],
                              ["remove-day", "Отменить рабочий день"],
                              ["add-days", "Добавить рабочие дни"],
                              ["remove-days", "Удалить рабочие дни"],
                              ["online-time", "Время онлайн-записи"],
                            ] as const
                          ).map(([action, label]) => (
                            <DropdownMenuItem
                              key={action}
                              onSelect={() =>
                                setScheduleAction({
                                  scope,
                                  employeeId,
                                  date: employeeDate,
                                  action,
                                })
                              }
                            >
                              {label}
                            </DropdownMenuItem>
                          ))}
                          <DropdownMenuItem
                            onSelect={() =>
                              router.push(
                                employeeScheduleHref({
                                  branchId: calendarBranchId,
                                  employeeId,
                                  date: employeeDate,
                                }),
                              )
                            }
                          >
                            Настроить график
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )
                : undefined
            }
            workIntervals={
              workIntervals.data
                ? workRows.flatMap((row) =>
                    typeof row.employee_id === "string" &&
                    typeof row.starts_at === "string" &&
                    typeof row.ends_at === "string"
                      ? [
                          {
                            id: row.recordID,
                            employeeId: row.employee_id,
                            kind: String(row.kind),
                            startsAt: row.starts_at,
                            endsAt: row.ends_at,
                          },
                        ]
                      : [],
                  )
                : undefined
            }
            selectedEmployeeId={filters.employee || undefined}
            scaleMinutes={scaleMinutes}
            appointments={filters.legacyEmployee ? [] : calendarAppointments}
            pointVisits={filters.legacyEmployee ? [] : pointVisits}
            archiveVisits={calendarArchive}
            reschedule={
              currentMove
                ? {
                    locked: moveLocked,
                    preview: movePreview
                      ? {
                          id: "reschedule-preview",
                          title: visitPersonLabel(
                            currentMove.record,
                            "client",
                            clientLabels[String(currentMove.record.client_id)],
                          ),
                          subtitle: moveServiceSummary,
                          startsAt: movePreview.startsAt,
                          endsAt: movePreview.endsAt,
                          employeeId: movePreview.employeeId,
                        }
                      : undefined,
                    conflict: Boolean(moveConflict(movePreview)),
                    onPreview: (slot) => {
                      if (!moveLocked) setMoveHover(slot);
                    },
                    onSelect: chooseMoveSlot,
                  }
                : undefined
            }
            canCreateSlot={canCreateCalendarSlot}
            onSlotClick={
              canCreate && !currentMove
                ? (selectedSlot) => {
                    if (canCreateCalendarSlot(selectedSlot)) slot(selectedSlot);
                  }
                : undefined
            }
            onAppointmentClick={selectAppointment}
            onArchiveClick={(id) => {
              const record = visibleArchive.find(
                (visit) => visit.recordID === id,
              );
              if (record) openArchive(record);
            }}
          />
        </>
      ) : (
        <Alert>
          <AlertDescription>
            Нет доступного филиала для журнала.
          </AlertDescription>
        </Alert>
      )}
      {canShowArchive && selectedArchive?.scope === archiveSelectionScope ? (
        <LegacyVisitDetail
          key={`${archiveSelectionScope}:${selectedArchive.record.recordID}`}
          record={selectedArchive.record}
          selectionScope={archiveSelectionScope}
          onClose={() => {
            cancelArchiveResolution();
            setSelectedArchive(undefined);
          }}
          onClientOpen={openClient}
          onSaved={(updated, expectedRevision, saveScope) => {
            if (
              saveScope !== archiveSelectionScope ||
              !canReadArchive ||
              !matchesLegacySelection(
                selectedArchiveRef.current,
                saveScope,
                updated.recordID,
                expectedRevision,
              )
            )
              return false;
            setSelectedArchive((current) =>
              matchesLegacySelection(
                current,
                saveScope,
                updated.recordID,
                expectedRevision,
              )
                ? { scope: saveScope, record: updated }
                : current,
            );
            void archive.mutate();
          }}
        />
      ) : null}
      {moveError && !currentMove ? (
        <Alert variant="destructive">
          <AlertDescription>{moveError}</AlertDescription>
        </Alert>
      ) : null}
      {moveContext && currentMove ? (
        <CalendarRescheduleMode
          key={moveScope}
          scope={moveScope}
          context={moveContext}
          destination={moveDestination}
          previewError={moveError || moveConflict(moveDestination)}
          client={visitPersonLabel(
            currentMove.record,
            "client",
            clientLabels[String(currentMove.record.client_id)],
          )}
          sourceEmployee={visitPersonLabel(
            currentMove.record,
            "employee",
            staffSnapshot?.labels[String(currentMove.record.employee_id)],
          )}
          employees={uniqueEmployees}
          canReadItems={canReadLookup("visit_items")}
          onChoose={chooseMoveSlot}
          onDestinationChange={setMoveDestination}
          onLockChange={setMoveLocked}
          onResources={(ids) =>
            setMoveResources((old) =>
              JSON.stringify(old) === JSON.stringify(ids) ? old : ids,
            )
          }
          onServiceSummary={setMoveServiceSummary}
          onLatest={(record) => {
            setMoving((old) =>
              old?.scope === scope ? { ...old, record } : old,
            );
            setMoveDestination(undefined);
            setMoveHover(undefined);
          }}
          onSaved={(record) => {
            refreshVisits();
            void moveVisits.mutate();
            returnFromMove(record);
          }}
          onReturn={() => returnFromMove()}
          onCancel={() => {
            setMoving(undefined);
            setMoveDestination(undefined);
            setMoveHover(undefined);
            setMoveError("");
          }}
        />
      ) : null}
      {!currentMove && selected?.scope === visitsScope ? (
        <RecordDetail
          key={`${visitsScope}:${selected.record.recordID}`}
          module={schema.modules.find((m) => m.handle === "visits")!}
          record={selected.record}
          onClose={() => setSelected(undefined)}
          onRefresh={refreshVisits}
          onClientOpen={openClient}
          onReschedule={beginReschedule}
        />
      ) : null}
      {selectedClient?.scope === scope ? (
        <CalendarClientDetail
          key={`${scope}:${selectedClient.id}`}
          clientId={selectedClient.id}
          onClose={() => setSelectedClient(undefined)}
          onRefresh={() => {
            void clients.mutate();
            void clientPhones.mutate();
          }}
        />
      ) : null}
      {initial?.scope === scope ? (
        <CommandDialog
          code={action}
          open
          onOpenChange={(open) => {
            if (!open) setInitial(undefined);
          }}
          initial={initial.values}
          onSuccess={() => {
            refreshVisits();
            setFinanceRevision((revision) => revision + 1);
          }}
        />
      ) : null}
      {scheduleAction?.scope === scope && canAdminSchedules ? (
        <EmployeeScheduleActions
          key={`${scope}:${scheduleAction.employeeId}:${scheduleAction.date}:${scheduleAction.action}`}
          employeeId={scheduleAction.employeeId}
          employeeName={
            employeeFilterOptions.find(
              (employee) => employee.id === scheduleAction.employeeId,
            )?.name
          }
          branchId={calendarBranchId}
          date={scheduleAction.date}
          action={scheduleAction.action}
          onClose={() => setScheduleAction(undefined)}
          onSaved={() => {
            refreshVisits();
            void workIntervals.mutate();
            void assignments.mutate();
            void employees.mutate();
          }}
        />
      ) : null}
    </div>
  );
}
