"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import useSWR from "swr";
import useSWRInfinite from "swr/infinite";
import { List, LoaderCircle, Plus, Rows3 } from "lucide-react";
import { api } from "@/lib/api";
import { dateLabel, recordLabel } from "@/lib/format";
import type {
  CursorRecordPage,
  ModuleDefinition,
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { RecordLabels } from "@/features/records/record-value";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { TaskBoard } from "./task-board";
import { TaskSheet, type TaskContext } from "./task-sheet";
import { taskTimeZoneFor, taskTitle, type TaskRecord } from "./task-utils";
import { useListState } from "@/features/records/use-list-state";
import {
  collectCursorRecords,
  cursorRecordPageKey,
  recordListRequestScope,
  recordListSelectionScope,
  validateCursorRecordPage,
  type CursorPageKey,
  type ScopedCursorPage,
} from "@/features/records/record-list-cursor";
import { taskCursorPath } from "./task-list-cursor";
import {
  readReferencePage,
  type ReferencePosition,
} from "@/features/records/reference-page";

const BOARD_PAGE_SIZE = 100;

function referenceFields(module: ModuleDefinition) {
  return module.fields.filter((field) => field.reference);
}

function taskContextFromFilters(
  fixedFilters: Record<string, string>,
  branchId: string,
): TaskContext {
  return {
    leadId: fixedFilters["filter.lead_id"] || undefined,
    clientId: fixedFilters["filter.client_id"] || undefined,
    branchId: fixedFilters["filter.branch_id"] || branchId || undefined,
  };
}

async function loadTaskPage([
  ,
  scope,
  path,
]: CursorPageKey): Promise<ScopedCursorPage> {
  const expectedLimit = Number(
    new URL(path, "http://localhost").searchParams.get("limit"),
  );
  const page = validateCursorRecordPage(
    await api<CursorRecordPage>(path),
    expectedLimit,
  );
  return { ...page, scope };
}

async function loadAssignees(networkId: string, scope: string) {
  const records: RecordData[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let position: ReferencePosition | null = { chunk: 0, cursor: null };
  while (position) {
    const page = await readReferencePage(
      { module: "employees", networkId, query: "", filters: {}, scope },
      position,
    );
    for (const record of page.records) {
      if (seen.has(record.recordID))
        throw new Error("Список сотрудников изменился. Повторите загрузку.");
      seen.add(record.recordID);
      records.push(record);
    }
    position = page.next;
    if (position?.cursor) {
      if (cursors.has(position.cursor))
        throw new Error("Список сотрудников изменился. Повторите загрузку.");
      cursors.add(position.cursor);
    }
  }
  return records;
}

export type TaskListProps = {
  fixedFilters?: Record<string, string>;
  context?: TaskContext;
  embedded?: boolean;
  showCreate?: boolean;
  onChanged?: () => void;
};

export function TaskList(props: TaskListProps) {
  const { identity, networkId, branchId } = useWorkspace();
  const scopeKey = `${identity.userId}:${networkId}:${branchId}`;
  return <TaskListSession key={scopeKey} {...props} />;
}

function TaskListSession({
  fixedFilters = {},
  context,
  embedded = false,
  showCreate = !embedded,
  onChanged,
}: TaskListProps) {
  const workspace = useWorkspace();
  const { networkId, branchId, timeZone, schema } = workspace;
  const params = useSearchParams();
  const initialView = params.get("view") === "board" ? "board" : "list";
  const [view, setViewState] = useState<"list" | "board">(
    embedded ? "list" : initialView,
  );
  const [selected, setSelected] = useState<{
    scope: string;
    task: TaskRecord;
  }>();
  const [createScope, setCreateScope] = useState("");
  const pageSizeId = useId();
  const {
    filters,
    limit,
    sort,
    update: updateState,
  } = useListState("due_at", embedded, "cursor");
  const [settled, setSettled] = useState(filters);
  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(JSON.parse(filterKey)), 250);
    return () => clearTimeout(timer);
  }, [filterKey]);

  const module = schema.modules.find((item) => item.handle === "sales_tasks");
  const canRead = Boolean(
    module &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("sales_tasks")),
  );
  const canWrite = schema.permissions.actions.includes("WF-13");
  const taskContext = context ?? taskContextFromFilters(fixedFilters, branchId);
  const employeeScope = JSON.stringify([
    workspace.identity.userId,
    networkId,
    schema.actor,
    schema.permissions,
  ]);
  const canReadEmployees =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("employees");
  const assignees = useSWR(
    !embedded && canReadEmployees ? ["task-assignees", employeeScope] : null,
    () => loadAssignees(networkId, employeeScope),
  );
  const listPath = taskCursorPath({
    networkId,
    branchId,
    fixedFilters,
    assignee: settled.assignee,
    limit,
    q: settled.q,
    sort: sort.key,
    direction: sort.direction,
  });
  const boardPath = taskCursorPath({
    networkId,
    branchId,
    fixedFilters,
    assignee: settled.assignee,
    limit: BOARD_PAGE_SIZE,
    q: settled.q,
    sort: "due_at",
    direction: "asc",
  });
  const requestScope = (basePath: string) =>
    recordListRequestScope({
      userId: workspace.identity.userId,
      networkId,
      branchId,
      module: "sales_tasks",
      timeZone,
      basePath,
      actorBranches: schema.actor.branches,
      actorRoles: schema.actor.roles,
      actorEmployeeId: schema.actor.employeeId,
      actorSuperuser: schema.actor.superuser,
      readableModules: schema.permissions.readableModules,
    });
  const listScope = requestScope(listPath);
  const boardScope = requestScope(boardPath);
  const selectionScope = recordListSelectionScope(
    view === "board" ? boardScope : listScope,
    JSON.stringify([filterKey, taskContext]),
  );
  const activeScope = useRef(selectionScope);
  activeScope.current = selectionScope;
  useEffect(() => {
    setSelected(undefined);
    setCreateScope("");
  }, [selectionScope]);
  const filtersPending = filterKey !== JSON.stringify(settled);
  const getListKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead && view === "list"
        ? cursorRecordPageKey(listScope, listPath, index, previous)
        : null,
    [canRead, view, listScope, listPath],
  );
  const getBoardKey = useCallback(
    (index: number, previous: ScopedCursorPage | null) =>
      canRead && view === "board"
        ? cursorRecordPageKey(boardScope, boardPath, index, previous)
        : null,
    [canRead, view, boardScope, boardPath],
  );
  const list = useSWRInfinite<ScopedCursorPage>(getListKey, loadTaskPage, {
    persistSize: false,
    revalidateAll: true,
    revalidateFirstPage: true,
    revalidateOnMount: true,
    keepPreviousData: false,
  });
  const board = useSWRInfinite<ScopedCursorPage>(getBoardKey, loadTaskPage, {
    persistSize: false,
    revalidateFirstPage: true,
    revalidateAll: true,
    revalidateOnMount: true,
    keepPreviousData: false,
  });
  const listPage = useMemo(
    () =>
      collectCursorRecords(filtersPending ? undefined : list.data, listScope),
    [filtersPending, list.data, listScope],
  );
  const boardPage = useMemo(
    () =>
      collectCursorRecords(filtersPending ? undefined : board.data, boardScope),
    [filtersPending, board.data, boardScope],
  );
  const boardRecords = boardPage.records as TaskRecord[];
  const hasMoreBoard = boardPage.hasMore && !board.error;
  const loadingMore = board.isValidating && boardRecords.length > 0;
  const referenceFieldDefinitions = module ? referenceFields(module) : [];
  const updateFilter = (next: Record<string, string>) =>
    updateState({
      filters: { ...filters, q: next.q ?? "", assignee: next.assignee ?? "" },
    });
  const setView = (next: string) => {
    if (embedded || !["list", "board"].includes(next)) return;
    const value = next as "list" | "board";
    setViewState(value);
    const nextParams = new URLSearchParams(window.location.search);
    if (value === "list") nextParams.delete("view");
    else nextParams.set("view", value);
    // Search/filter state also uses native history. Mixing it with a pending
    // router.replace can restore a stale `view=board` after a rapid keystroke.
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${nextParams.size ? `?${nextParams}` : ""}${window.location.hash}`,
    );
  };
  const reload = async () => {
    await Promise.all([list.setSize(1), board.setSize(1)]);
  };
  const changed = (scope: string) => {
    if (activeScope.current !== scope) return;
    void reload();
    onChanged?.();
  };

  if (!canRead)
    return (
      <EmptyState
        title="Раздел недоступен"
        description="У вашей учётной записи нет доступа к задачам."
      />
    );

  const records = listPage.records as TaskRecord[];
  const effectiveSelected =
    selected?.scope === selectionScope ? selected.task : undefined;
  const createOpen = createScope === selectionScope;
  const selectTask = (task: TaskRecord) =>
    setSelected({ scope: selectionScope, task });
  const assigneeOptions = Array.from(
    new Map(
      (assignees.data ?? [])
        .filter((employee) => String(employee.user_id ?? "").trim())
        .map((employee) => [
          String(employee.user_id).trim(),
          {
            value: String(employee.user_id).trim(),
            label: recordLabel(employee),
          },
        ]),
    ).values(),
  );
  if (
    filters.assignee &&
    !assigneeOptions.some((option) => option.value === filters.assignee)
  ) {
    assigneeOptions.push({
      value: filters.assignee,
      label: assignees.isLoading ? "Загрузка…" : "Ответственный недоступен",
    });
  }
  const fields: FilterField[] = [
    {
      id: "q",
      type: "text",
      label: "Поиск",
      placeholder: "Найти задачу…",
    },
    ...(!embedded && canReadEmployees
      ? [
          {
            id: "assignee",
            type: "select" as const,
            label: "Ответственный",
            placeholder: "Все ответственные",
            options: assigneeOptions,
          },
        ]
      : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {!embedded ? (
        <PageHeader title="Задачи">
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={view}
              onValueChange={setView}
              aria-label="Представление задач"
            >
              <ToggleGroupItem value="board">
                <Rows3 data-icon="inline-start" />
                Доска
              </ToggleGroupItem>
              <ToggleGroupItem value="list">
                <List data-icon="inline-start" />
                Список
              </ToggleGroupItem>
            </ToggleGroup>
            {showCreate && canWrite ? (
              <Button
                type="button"
                onClick={() => setCreateScope(selectionScope)}
              >
                <Plus data-icon="inline-start" />
                Новая задача
              </Button>
            ) : null}
          </div>
        </PageHeader>
      ) : showCreate && canWrite ? (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Задачи</h2>
          <Button
            type="button"
            variant="outline"
            onClick={() => setCreateScope(selectionScope)}
          >
            <Plus data-icon="inline-start" />
            Добавить задачу
          </Button>
        </div>
      ) : embedded ? (
        <h2 className="text-lg font-semibold">Задачи</h2>
      ) : null}
      {!embedded ? (
        <FilterBar
          fields={fields}
          value={{ q: filters.q, assignee: filters.assignee }}
          onChange={updateFilter}
        >
          {!fixedFilters["filter.lead_id"] ? (
            <PageBranchFilter showForSingleBranch />
          ) : null}
        </FilterBar>
      ) : null}
      {assignees.error && !embedded ? (
        <Alert variant="destructive">
          <AlertDescription>
            Не удалось загрузить ответственных.{" "}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void assignees.mutate()}
            >
              Повторить
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {view === "list" || embedded ? (
        <div className="min-w-0 rounded-xl border bg-card shadow-sm">
          <RecordLabels
            records={records as RecordData[]}
            fields={referenceFieldDefinitions}
          >
            <DataTable
              columns={[
                {
                  key: "title",
                  label: "Задача",
                  sortable: true,
                  render: (task) => (
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto max-w-full justify-start px-0 text-left whitespace-normal"
                      onClick={() => selectTask(task as TaskRecord)}
                    >
                      {taskTitle(task as TaskRecord)}
                    </Button>
                  ),
                },
                ...(!embedded
                  ? [
                      {
                        key: "client_id",
                        label: "Клиент",
                        render: (task: RecordData) =>
                          task.client_id ? (
                            <Link
                              href={`/clients/${encodeURIComponent(String(task.client_id))}`}
                              className="underline-offset-4 hover:underline"
                            >
                              <ReferenceLabel
                                module="clients"
                                value={task.client_id}
                              />
                            </Link>
                          ) : (
                            "—"
                          ),
                      },
                      {
                        key: "lead_id",
                        label: "Сделка",
                        render: (task: RecordData) =>
                          task.lead_id ? (
                            <Link
                              href={`/leads?leadId=${encodeURIComponent(String(task.lead_id))}`}
                              className="underline-offset-4 hover:underline"
                            >
                              <ReferenceLabel
                                module="leads"
                                value={task.lead_id}
                              />
                            </Link>
                          ) : (
                            "—"
                          ),
                      },
                    ]
                  : []),
                {
                  key: "due_at",
                  label: "Срок",
                  sortable: true,
                  render: (task) =>
                    task.due_at
                      ? dateLabel(
                          task.due_at,
                          taskTimeZoneFor(
                            task as TaskRecord,
                            workspace.branches,
                            timeZone,
                            taskContext.branchId,
                          ),
                          true,
                        )
                      : "Без срока",
                },
                {
                  key: "done_at",
                  label: "Статус",
                  render: (task) => (task.done_at ? "Выполнена" : "Открыта"),
                },
              ]}
              records={records}
              loading={list.isLoading || filtersPending}
              error={
                !records.length && !filtersPending
                  ? list.error?.message
                  : undefined
              }
              onRetry={() => void list.mutate()}
              onRowClick={(task) => selectTask(task as TaskRecord)}
              caption="Список задач"
              sort={sort}
              onSort={(key) =>
                updateState({
                  sort: {
                    key,
                    direction:
                      sort.key === key && sort.direction === "asc"
                        ? "desc"
                        : "asc",
                  },
                })
              }
            />
          </RecordLabels>
          {listPage.unstable ? (
            <Alert className="mx-4 mb-4">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                Список изменился во время загрузки. Обновите его перед
                продолжением.
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void reload()}
                >
                  Обновить список
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {records.length && list.error ? (
            <Alert className="mx-4 mb-4" variant="destructive">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                {list.error.message}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void list.mutate()}
                >
                  Повторить
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <nav aria-label="Загрузка списка" className="pagination" data-inset>
            <p aria-live="polite">
              {list.isLoading || filtersPending
                ? "Загрузка…"
                : list.error && !records.length
                  ? "Не удалось загрузить список"
                  : records.length
                    ? `Показано ${new Intl.NumberFormat("ru-RU").format(records.length)} задач${listPage.hasMore ? ", есть ещё" : ""}`
                    : "Нет задач"}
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
              {listPage.hasMore ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    list.isValidating || filtersPending || Boolean(list.error)
                  }
                  onClick={() => void list.setSize((size) => size + 1)}
                >
                  {list.isValidating ? (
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
        </div>
      ) : (
        <TaskBoard
          records={boardRecords}
          loading={board.isLoading || filtersPending}
          error={
            !boardRecords.length && !filtersPending
              ? board.error?.message
              : undefined
          }
          timeZone={timeZone}
          branches={workspace.branches}
          today={new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date())}
          fields={referenceFieldDefinitions}
          onSelect={selectTask}
          hasMore={hasMoreBoard}
          loaded={boardRecords.length}
          loadingMore={loadingMore}
          onLoadMore={() => {
            if (board.error) void board.mutate();
            else if (hasMoreBoard && !board.isValidating)
              void board.setSize((size) => size + 1);
          }}
        />
      )}
      {view === "board" && boardPage.unstable ? (
        <Alert>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Доска изменилась во время загрузки. Обновите её перед продолжением.
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void reload()}
            >
              Обновить доску
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {view === "board" && boardRecords.length && board.error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {board.error.message}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void board.mutate()}
            >
              Повторить
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {effectiveSelected ? (
        <TaskSheet
          key={`task:${effectiveSelected.recordID}:${taskContext.branchId ?? "all"}`}
          task={effectiveSelected}
          context={taskContext}
          open
          onOpenChange={(open) => {
            if (!open)
              setSelected((current) =>
                current?.scope === selectionScope ? undefined : current,
              );
          }}
          onChanged={() => changed(selectionScope)}
        />
      ) : null}
      {createOpen ? (
        <TaskSheet
          key={`new:${taskContext.leadId ?? taskContext.clientId ?? "any"}:${taskContext.branchId ?? "all"}`}
          context={taskContext}
          open
          onOpenChange={(open) => {
            if (!open)
              setCreateScope((current) =>
                current === selectionScope ? "" : current,
              );
          }}
          onChanged={() => changed(selectionScope)}
        />
      ) : null}
    </div>
  );
}
