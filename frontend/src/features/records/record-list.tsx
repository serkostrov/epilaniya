"use client";
import { canRunGenericCommand } from "@/features/commands/catalog";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import useSWRInfinite from "swr/infinite";
import { Plus, MoreHorizontal, LoaderCircle } from "lucide-react";
import { Temporal } from "@js-temporal/polyfill";
import { api, recordPath } from "@/lib/api";
import type {
  CursorRecordPage,
  FieldDefinition,
  RecordData,
} from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { DataTable } from "@/components/shared/data-table";
import { EmptyState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import dynamic from "next/dynamic";
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);
const RecordEditor = dynamic(
  () => import("./record-editor").then((module) => module.RecordEditor),
  { ssr: false },
);
import { RecordDetail } from "./record-detail";
import { RecordLabels, RecordValue } from "./record-value";
import {
  visitPersonLabel,
  visitReferenceId,
} from "@/features/calendar/calendar-visit-model";
import { actionLabels, type ListDefinition } from "./catalog";
import {
  presentationActionVisibility,
  presentationFieldVisibility,
  type RecordPresentation,
} from "./presentation";
import { useListState } from "./use-list-state";
import { canFilterClientVisits, clientVisitQuery } from "./client-visit-filter";
import { clientVisitFilterFields } from "./client-visit-filter-fields";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  recordListRequestScope,
  recordListSelectionScope,
  validateCursorRecordPage,
  type CursorPageKey,
  type ScopedCursorPage,
} from "./record-list-cursor";

export function RecordList({
  definition,
  fixedFilters = {},
  children,
  embedded = false,
  hideTitle = false,
  tabPanel,
  onActionSuccess,
  renderCell,
  renderDetail,
  presentation = "record",
}: {
  definition: ListDefinition;
  fixedFilters?: Record<string, string>;
  children?: React.ReactNode;
  embedded?: boolean;
  hideTitle?: boolean;
  tabPanel?: { id: string; labelledBy: string };
  onActionSuccess?: () => void;
  presentation?: RecordPresentation;
  renderCell?: (record: RecordData, field: FieldDefinition) => ReactNode;
  renderDetail?: (options: {
    record: RecordData;
    onClose: () => void;
    onRefresh: () => void;
    onSaved: (record: RecordData, expectedRevision: number) => void;
  }) => ReactNode;
}) {
  const { identity, networkId, branchId, timeZone, schema } = useWorkspace();
  const {
    filters,
    limit,
    sort,
    update: updateState,
  } = useListState(
    definition.dateField ?? "recordID",
    embedded,
    "cursor",
    definition.defaultFilters,
  );
  const pageSizeId = useId();
  const [settled, setSettled] = useState(filters);
  const [action, setAction] = useState("");
  const [edit, setEdit] = useState(false);
  const [selected, setSelected] = useState<{
    scope: string;
    record: RecordData;
  }>();
  const previousModule = useRef(definition.module);
  const module = schema.modules.find((m) => m.handle === definition.module);
  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    const timeout = setTimeout(() => setSettled(JSON.parse(filterKey)), 250);
    return () => clearTimeout(timeout);
  }, [filterKey]);
  const moduleChanged = previousModule.current !== definition.module;
  useEffect(() => {
    if (!moduleChanged) return;
    previousModule.current = definition.module;
    setAction("");
    setEdit(false);
    setSelected(undefined);
    setSettled(filters);
  }, [definition.module, filters, moduleChanged]);
  const effectiveSettled = moduleChanged ? filters : settled;
  const query: Record<string, string | number | undefined> = {
    ...Object.fromEntries(
      Object.entries(fixedFilters).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
    limit,
    pagination: "cursor",
    ...clientVisitQuery(definition.module, effectiveSettled),
    q: effectiveSettled.q,
    sort: sort.key,
    direction: sort.direction,
  };
  if (definition.module === "clients") {
    for (const field of ["last_name", "first_name", "middle_name", "phone"]) {
      if (effectiveSettled[field])
        query[`search.${field}`] = effectiveSettled[field];
    }
  }
  if (definition.branchField && branchId)
    query[`filter.${definition.branchField}`] = branchId;
  if (definition.statusField && effectiveSettled.status)
    query[`filter.${definition.statusField}`] = effectiveSettled.status;
  if (definition.dateField) {
    const isDate =
      module?.fields.find((f) => f.name === definition.dateField)
        ?.logical_type === "D";
    try {
      if (effectiveSettled.from)
        query[`from.${definition.dateField}`] = isDate
          ? effectiveSettled.from
          : Temporal.PlainDate.from(effectiveSettled.from)
              .toZonedDateTime(timeZone)
              .toInstant()
              .toString();
      if (effectiveSettled.to) {
        const day = Temporal.PlainDate.from(effectiveSettled.to).add({
          days: 1,
        });
        query[`to.${definition.dateField}`] = isDate
          ? day.toString()
          : day.toZonedDateTime(timeZone).toInstant().toString();
      }
    } catch {
      /* Native date inputs can be incomplete while typing. */
    }
  }
  const canRead = Boolean(
    module &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(module.handle)),
  );
  const basePath = recordPath(definition.module, networkId, query);
  const requestScope = recordListRequestScope({
    userId: identity.userId,
    networkId,
    branchId,
    module: definition.module,
    timeZone,
    basePath,
    actorBranches: schema.actor.branches,
    actorRoles: schema.actor.roles,
    actorEmployeeId: schema.actor.employeeId,
    actorSuperuser: schema.actor.superuser,
    readableModules: schema.permissions.readableModules,
  });
  const selectionScope = recordListSelectionScope(requestScope, filterKey);
  const previousScope = useRef(selectionScope);
  const scopeChanged = previousScope.current !== selectionScope;
  useEffect(() => {
    previousScope.current = selectionScope;
    setAction("");
    setEdit(false);
    setSelected(undefined);
  }, [selectionScope]);
  const activeScope = useRef(selectionScope);
  activeScope.current = selectionScope;
  const filtersPending = filterKey !== JSON.stringify(effectiveSettled);
  const getPageKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead
        ? cursorRecordPageKey(requestScope, basePath, index, previous)
        : null,
    [canRead, requestScope, basePath],
  );
  const result = useSWRInfinite<ScopedCursorPage>(
    getPageKey,
    async ([, scope, path]: CursorPageKey) => {
      const expectedLimit = Number(
        new URLSearchParams(path.split("?")[1]).get("limit"),
      );
      const page = validateCursorRecordPage(
        await api<CursorRecordPage>(path),
        expectedLimit,
      );
      return { ...page, scope };
    },
    {
      persistSize: false,
      revalidateAll: true,
      revalidateFirstPage: true,
      keepPreviousData: false,
    },
  );
  const { records, hasMore, unstable } = useMemo(
    () =>
      collectCursorRecords(
        filtersPending ? undefined : result.data,
        requestScope,
      ),
    [filtersPending, result.data, requestScope],
  );
  const effectiveAction = moduleChanged || scopeChanged ? "" : action;
  const effectiveEdit = moduleChanged || scopeChanged ? false : edit;
  const effectiveSelected =
    !moduleChanged && !scopeChanged && selected?.scope === selectionScope
      ? selected.record
      : undefined;
  const refreshList = (scope = selectionScope) => {
    if (activeScope.current !== scope) return;
    void result.setSize(1);
    onActionSuccess?.();
  };
  if (
    !module ||
    (schema.permissions.readableModules &&
      !schema.permissions.readableModules.includes(module.handle))
  )
    return (
      <div className="flex min-w-0 flex-col gap-6">
        {children}
        <EmptyState
          title="Раздел недоступен"
          description="У вашей учётной записи нет доступа к этим данным."
        />
      </div>
    );
  const availableFields = definition.columns
    .map((name) => module.fields.find((f) => f.name === name))
    .filter((f) => f !== undefined)
    .filter((field) =>
      presentationFieldVisibility(module, field, presentation),
    );
  const status = module.fields.find((f) => f.name === definition.statusField);
  const fields: FilterField[] = [
    {
      id: "q",
      type: "text",
      label: "Поиск",
      placeholder:
        definition.module === "clients" ? "ФИО или телефон…" : "Найти запись…",
    },
  ];
  if (definition.module === "clients")
    fields.push(
      { id: "last_name", type: "text", label: "Фамилия" },
      { id: "first_name", type: "text", label: "Имя" },
      { id: "middle_name", type: "text", label: "Отчество" },
      { id: "phone", type: "text", label: "Телефон" },
    );
  if (status?.options || status?.logical_type === "B")
    fields.push({
      id: "status",
      type: "select",
      label: status.label,
      options: Object.entries(
        status.options ?? { true: "Активные", false: "Неактивные" },
      ).map(([value, label]) => ({ value, label })),
    });
  if (
    definition.module === "clients" &&
    canFilterClientVisits(schema.permissions.readableModules)
  )
    fields.push(...clientVisitFilterFields);
  if (definition.dateField)
    fields.push(
      { id: "from", type: "date", label: "С даты" },
      { id: "to", type: "date", label: "По дату" },
    );
  const allowed = (code: string) =>
    presentationActionVisibility(code) && canRunGenericCommand(schema, code);
  const update = (next: Record<string, string>) => {
    updateState({ filters: next });
  };
  const commands = (definition.actions ?? []).filter(allowed);
  const primary =
    definition.primaryAction && allowed(definition.primaryAction)
      ? definition.primaryAction
      : undefined;
  const create =
    schema.permissions.editableModules.includes(module.handle) && !primary;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {!embedded && (!hideTitle || commands.length > 0 || primary || create) ? (
        <PageHeader
          title={definition.title}
          description={definition.description}
          hideTitle={hideTitle}
        >
          {commands.length ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  <MoreHorizontal data-icon="inline-start" />
                  Действия
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuGroup>
                  {commands.map((code) => (
                    <DropdownMenuItem
                      key={code}
                      onSelect={() => setAction(code)}
                    >
                      {actionLabels[code]}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {primary ? (
            <Button onClick={() => setAction(primary)}>
              <Plus data-icon="inline-start" />
              {actionLabels[primary]}
            </Button>
          ) : create ? (
            <Button
              onClick={() => setEdit(true)}
              disabled={module.handle === "visit_categories" && !branchId}
              title={
                module.handle === "visit_categories" && !branchId
                  ? "Выберите филиал"
                  : undefined
              }
            >
              <Plus data-icon="inline-start" />
              Добавить
            </Button>
          ) : null}
        </PageHeader>
      ) : null}
      {children}
      <FilterBar
        timeZone={timeZone}
        fields={fields}
        value={filters}
        onChange={update}
      >
        {definition.branchField ? <PageBranchFilter /> : null}
      </FilterBar>
      {definition.module === "clients" &&
      (filters.visitHistory || filters.withoutFuture) ? (
        <p className="text-sm text-muted-foreground">
          Учитывается история доступных вам филиалов.
        </p>
      ) : null}
      <div
        className="min-w-0 rounded-xl border bg-card shadow-sm"
        id={tabPanel?.id}
        role={tabPanel ? "tabpanel" : undefined}
        aria-labelledby={tabPanel?.labelledBy}
        tabIndex={tabPanel ? 0 : undefined}
      >
        <RecordLabels records={records} fields={availableFields}>
          <DataTable
            activateRows={definition.module === "employees"}
            columns={availableFields.map((field) => ({
              key: field.name,
              label: field.label,
              sortable:
                !["J", "FS"].includes(field.logical_type) &&
                !field.multi &&
                !field.logical_type.startsWith("RS:"),
              render: (record) =>
                renderCell ? (
                  renderCell(record, field)
                ) : definition.module === "clients" &&
                  field.name === "full_name" ? (
                  <button
                    type="button"
                    className="font-medium text-left underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelected({ scope: selectionScope, record });
                    }}
                  >
                    {String(record.full_name || "Без имени")}
                  </button>
                ) : definition.module === "visits" &&
                  ["client_id", "employee_id"].includes(field.name) &&
                  !visitReferenceId(record[field.name]) ? (
                  visitPersonLabel(
                    record,
                    field.name === "client_id" ? "client" : "employee",
                  )
                ) : (
                  <RecordValue field={field} value={record[field.name]} />
                ),
            }))}
            records={records}
            loading={result.isLoading || filtersPending}
            error={!records.length ? result.error?.message : undefined}
            onRetry={() => refreshList()}
            sort={sort}
            onSort={(key) => {
              updateState({
                sort: {
                  key,
                  direction:
                    sort.key === key && sort.direction === "asc"
                      ? "desc"
                      : "asc",
                },
              });
            }}
            onRowClick={(record) =>
              setSelected({ scope: selectionScope, record })
            }
            caption={definition.title}
          />
          {unstable ? (
            <Alert className="mx-4 mb-4">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                Список изменился во время загрузки. Обновите его перед
                продолжением.
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => refreshList()}
                >
                  Обновить список
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {records.length && result.error ? (
            <Alert className="mx-4 mb-4" variant="destructive">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                {result.error.message}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => refreshList()}
                >
                  Повторить
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <nav aria-label="Загрузка списка" className="pagination" data-inset>
            <p aria-live="polite">
              {result.isLoading || filtersPending
                ? "Загрузка…"
                : result.error && !records.length
                  ? "Не удалось загрузить список"
                  : records.length
                    ? `Показано ${new Intl.NumberFormat("ru-RU").format(records.length)} записей${hasMore ? ", есть ещё" : ""}`
                    : "Нет записей"}
            </p>
            <div className="pagination-controls">
              <div className="pagination-size">
                <label htmlFor={pageSizeId}>На странице</label>
                <NativeSelect
                  id={pageSizeId}
                  value={String(limit)}
                  onChange={(event) =>
                    updateState({ limit: Number(event.target.value) })
                  }
                >
                  {[20, 25, 50, 100].map((size) => (
                    <NativeSelectOption key={size} value={size}>
                      {size}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              {hasMore ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    result.isValidating ||
                    filtersPending ||
                    Boolean(result.error)
                  }
                  onClick={() => void result.setSize((size) => size + 1)}
                >
                  {result.isValidating ? (
                    <LoaderCircle
                      data-icon="inline-start"
                      className="animate-spin"
                    />
                  ) : null}
                  Показать ещё
                </Button>
              ) : null}
            </div>
          </nav>
        </RecordLabels>
      </div>
      {effectiveSelected && renderDetail ? (
        renderDetail({
          record: effectiveSelected,
          onClose: () =>
            setSelected((current) =>
              current?.scope === selectionScope &&
              current.record.recordID === effectiveSelected.recordID
                ? undefined
                : current,
            ),
          onRefresh: () => refreshList(),
          onSaved: (updated, expectedRevision) => {
            setSelected((current) =>
              activeScope.current === selectionScope &&
              current?.scope === selectionScope &&
              current.record.recordID === updated.recordID &&
              current.record.revision === expectedRevision &&
              String(current.record.network_id) ===
                String(updated.network_id) &&
              String(current.record.branch_id) === String(updated.branch_id)
                ? { scope: selectionScope, record: updated }
                : current,
            );
            refreshList();
          },
        })
      ) : effectiveSelected ? (
        <RecordDetail
          key={`${selectionScope}:${effectiveSelected.recordID}`}
          module={module}
          record={effectiveSelected}
          presentation={presentation}
          onClose={() =>
            setSelected((current) =>
              current?.scope === selectionScope &&
              current.record.recordID === effectiveSelected.recordID
                ? undefined
                : current,
            )
          }
          onRefresh={() => refreshList()}
        />
      ) : null}
      {effectiveEdit ? (
        <RecordEditor
          module={module}
          open
          presentation={presentation}
          onOpenChange={setEdit}
          onSuccess={() => {
            refreshList();
          }}
        />
      ) : null}
      {effectiveAction ? (
        <CommandDialog
          code={effectiveAction}
          open
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          initial={{
            ...(branchId ? { branchId } : {}),
            ...(fixedFilters["filter.client_id"]
              ? { clientId: fixedFilters["filter.client_id"] }
              : {}),
          }}
          onSuccess={() => {
            refreshList();
          }}
        />
      ) : null}
    </div>
  );
}
