"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import useSWRInfinite from "swr/infinite";
import { Check, Ellipsis, FileText, Pencil, Pin, PinOff } from "lucide-react";
import { fetcher } from "@/lib/api";
import { dateLabel, money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { MessageItem } from "./message-timeline";
import { getLeadTimelineKey } from "./lead-timeline-key";
import { LeadNextTask } from "./lead-next-task";
import { useLeadNotePin } from "./lead-note-pin";
import { LeadNoteEditDialog, type LeadNoteEditContext } from "./lead-note-edit-dialog";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from "@/components/ui/message-scroller";
import {
  taskTimeZoneFor,
  taskTitle,
  type TaskRecord,
} from "@/features/tasks/task-utils";

export type LeadActivity = {
  id: string;
  kind: string;
  occurredAt: string;
  data: Record<string, unknown>;
};

export type ActivityPage = {
  events: LeadActivity[];
  nextCursor: string | null;
  openTasks?: TaskRecord[];
  pinnedNotes?: LeadActivity[];
};

type NotePinChange = (event: LeadActivity, pinned: boolean) => void;
type NoteEdit = (event: LeadActivity, trigger: HTMLButtonElement | null) => void;

type ActivityLayout = "timeline" | "workspace";
type RecordingScope = { leadId: string; networkId: string };

function taskFromEvent(event: LeadActivity): TaskRecord {
  const data = event.data;
  return {
    ...data,
    recordID: String(data.recordID ?? event.id.replace(/^sales_tasks:/, "")),
    module: "sales_tasks",
    revision: Number(data.revision ?? 1),
  } as TaskRecord;
}

function taskFromOpenTask(task: TaskRecord): TaskRecord {
  return { ...task, module: task.module || "sales_tasks" };
}

function TaskActivity({
  task,
  occurredAt,
  timeZone,
  branches,
  onSelect,
}: {
  task: TaskRecord;
  occurredAt?: string;
  timeZone: string;
  branches: RecordData[];
  onSelect?: (task: TaskRecord) => void;
}) {
  const done = Boolean(task.done_at);
  const taskTimeZone = taskTimeZoneFor(task, branches, timeZone);
  const date = occurredAt || (done ? String(task.done_at ?? "") : "");
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-start gap-2 rounded-lg border bg-card px-3 py-2 text-left text-sm transition-colors hover:bg-accent disabled:cursor-default disabled:hover:bg-card"
      onClick={() => onSelect?.(task)}
      disabled={!onSelect}
      aria-label={`${done ? "Выполненная задача" : "Открытая задача"}: ${taskTitle(task)}`}
    >
      <span
        className={
          done
            ? "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
            : "mt-0.5 size-5 shrink-0 rounded-full border text-transparent"
        }
        aria-hidden="true"
      >
        {done ? <Check className="size-3.5" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={
            done
              ? "block break-words line-through opacity-70"
              : "block break-words"
          }
        >
          {taskTitle(task)}
        </span>
        <span className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>
            {task.due_at
              ? `Срок: ${dateLabel(task.due_at, taskTimeZone, true)}`
              : "Без срока"}
          </span>
          {date ? (
            <time dateTime={date}>
              {done ? "Выполнена: " : "Добавлена: "}
              {dateLabel(date, taskTimeZone, true)}
            </time>
          ) : null}
        </span>
      </span>
    </button>
  );
}

function NoteActivity({
  event,
  timeZone,
  pinned = false,
  onPinChange,
  onEdit,
}: {
  event: LeadActivity;
  timeZone: string;
  pinned?: boolean;
  onPinChange?: NotePinChange;
  onEdit?: NoteEdit;
}) {
  const data = event.data;
  const PinIcon = pinned ? PinOff : Pin;
  const edit = data.canEdit === true ? onEdit : undefined;
  const trigger = useRef<HTMLButtonElement>(null);
  const openingEditor = useRef(false);
  return (
    <div className="shrink-0 rounded-lg border bg-card px-3 py-2 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
          <span>Примечание</span>
        </div>
        {onPinChange || edit ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={trigger}
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Действия с примечанием"
                className="-my-1"
              >
                <Ellipsis aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
              if (openingEditor.current) event.preventDefault();
              openingEditor.current = false;
            }}>
              <DropdownMenuGroup>
                {onPinChange ? (
                  <DropdownMenuItem onSelect={() => onPinChange(event, !pinned)}>
                    <PinIcon aria-hidden="true" />
                    {pinned ? "Открепить" : "Закрепить"}
                  </DropdownMenuItem>
                ) : null}
                {edit ? (
                  <DropdownMenuItem onSelect={() => {
                    openingEditor.current = true;
                    edit(event, trigger.current);
                  }}>
                    <Pencil aria-hidden="true" />
                    Редактировать
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      <p className="mt-2 whitespace-pre-wrap break-words">
        {String(data.body ?? "")}
      </p>
      <div className="mt-2 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
        {data.authorName ? <span>{String(data.authorName)}</span> : null}
        <time dateTime={event.occurredAt}>
          {dateLabel(event.occurredAt, timeZone, true)}
        </time>
        {typeof data.editedAt === "string" ? (
          <time dateTime={data.editedAt}>Изменено {dateLabel(data.editedAt, timeZone, true)}</time>
        ) : null}
      </div>
    </div>
  );
}

function ActivityFact({
  event,
  timeZone,
  recordingScope,
}: {
  event: LeadActivity;
  timeZone: string;
  recordingScope?: RecordingScope;
}) {
  const data = event.data;
  const callId = String(data.recordID ?? "");
  const recordingUrl =
    event.kind === "calls" && data.has_recording === true && recordingScope &&
    /^[1-9]\d{0,18}$/.test(callId)
      ? `/api/domain/v1/leads/${encodeURIComponent(recordingScope.leadId)}/calls/${callId}/recording?networkId=${encodeURIComponent(recordingScope.networkId)}`
      : undefined;
  const callDirection = data.provider_result === "missed" && data.direction === "in"
    ? "Пропущенный"
    : data.direction === "in" ? "Входящий" : "Исходящий";
  const callDetails = data.provider_result === "unanswered"
    ? " · без ответа"
    : data.duration_seconds ? ` · ${String(data.duration_seconds)} сек.` : "";
  const label =
    event.kind === "lead_created"
      ? "Сделка создана"
      : event.kind === "stage_changed"
        ? `${String(data.from)} → ${String(data.to)}`
        : event.kind === "calls"
          ? `${callDirection} звонок${callDetails}`
          : event.kind === "visits"
            ? `Создан визит · ${dateLabel(data.starts_at, timeZone, true)}`
            : event.kind === "sales"
              ? `Оформлена продажа · ${money(data.total_minor)}`
              : "Изменение сделки";
  return (
    <div className="mx-auto flex max-w-full flex-col items-center gap-1 rounded-lg border bg-background px-3 py-2 text-center text-xs">
      <span className="font-medium wrap-anywhere">{label}</span>
      {event.kind === "calls" && typeof data.employee_name === "string" && (
        <span className="text-muted-foreground">{data.employee_name}</span>
      )}
      <time className="text-muted-foreground" dateTime={event.occurredAt}>
        {dateLabel(event.occurredAt, timeZone, true)}
      </time>
      {recordingUrl && (
        <audio
          className="w-64 max-w-full"
          aria-label="Запись звонка"
          controls
          preload="none"
          src={recordingUrl}
        />
      )}
    </div>
  );
}

function ActivityEvent({
  event,
  timeZone,
  recordingScope,
  branches,
  onTaskSelect,
  onNotePinChange,
  onNoteEdit,
}: {
  event: LeadActivity;
  timeZone: string;
  recordingScope?: RecordingScope;
  branches: RecordData[];
  onTaskSelect?: (task: TaskRecord) => void;
  onNotePinChange?: NotePinChange;
  onNoteEdit?: NoteEdit;
}) {
  if (event.kind === "messages")
    return (
      <MessageItem
        message={
          {
            ...event.data,
            recordID: String(event.data.recordID),
            module: "messages",
            revision: 1,
          } as RecordData
        }
        timeZone={timeZone}
      />
    );
  if (event.kind === "lead_note")
    return (
      <NoteActivity
        event={event}
        timeZone={timeZone}
        onPinChange={onNotePinChange}
        onEdit={onNoteEdit}
      />
    );
  if (event.kind === "sales_tasks")
    return (
      <TaskActivity
        task={taskFromEvent(event)}
        occurredAt={event.occurredAt}
        timeZone={timeZone}
        branches={branches}
        onSelect={onTaskSelect}
      />
    );
  return <ActivityFact event={event} timeZone={timeZone} recordingScope={recordingScope} />;
}

export function LeadActivityView({
  events,
  pinnedNotes = [],
  onNotePinChange,
  noteEditing,
  timeZone,
  branches = [],
  openTasks = [],
  older,
  onTaskSelect,
  nextTaskSection,
  className = "h-[min(58vh,42rem)] min-h-64",
  layout = "timeline",
  recordingScope,
}: {
  events: LeadActivity[];
  pinnedNotes?: LeadActivity[];
  onNotePinChange?: NotePinChange;
  noteEditing?: LeadNoteEditContext;
  timeZone: string;
  branches?: RecordData[];
  openTasks?: TaskRecord[];
  older?: ReactNode;
  onTaskSelect?: (task: TaskRecord) => void;
  nextTaskSection?: (
    task: TaskRecord | undefined,
    remaining: ReactNode,
  ) => ReactNode;
  className?: string;
  layout?: ActivityLayout;
  recordingScope?: RecordingScope;
}) {
  const [selectedNote, setSelectedNote] = useState<{ event: LeadActivity; trigger: HTMLButtonElement | null } | null>(null);
  const onNoteEdit: NoteEdit | undefined = noteEditing
    ? (event, trigger) => setSelectedNote({ event, trigger })
    : undefined;
  const [nextTask, ...remainingTasks] = openTasks;
  const timelineTasks = layout === "timeline" ? openTasks : [];
  const remaining =
    layout === "workspace" && remainingTasks.length ? (
      <details>
        <summary className="w-fit cursor-pointer text-sm text-muted-foreground">
          Другие открытые задачи ({remainingTasks.length})
        </summary>
        <div className="mt-2 flex max-h-40 flex-col gap-2 overflow-y-auto overscroll-contain">
          {remainingTasks.map((task) => (
            <TaskActivity
              key={task.recordID}
              task={task}
              timeZone={timeZone}
              branches={branches}
              onSelect={onTaskSelect}
            />
          ))}
        </div>
      </details>
    ) : null;
  const pinnedIds = new Set(pinnedNotes.map(({ id }) => id));
  const visibleEvents = events.filter(
    (event) =>
      !pinnedIds.has(event.id) &&
      (!openTasks.length ||
        event.kind !== "sales_tasks" ||
        Boolean(event.data.done_at)),
  );
  return (
    <>
      {pinnedNotes.length ? (
        <section
          aria-label="Закреплённые примечания"
          className="flex max-h-[min(32dvh,17rem)] shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain border-b bg-muted/60 px-3 py-2.5"
        >
          <h3 className="flex items-center gap-2 text-sm font-medium">
            <Pin className="size-4 text-muted-foreground" aria-hidden="true" />
            Закреплённые примечания
          </h3>
          {pinnedNotes.map((event) => (
            <NoteActivity
              key={event.id}
              event={event}
              timeZone={timeZone}
              pinned
              onPinChange={onNotePinChange}
              onEdit={onNoteEdit}
            />
          ))}
        </section>
      ) : null}
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <MessageScroller className={className} aria-label="История сделки">
          <MessageScrollerViewport>
            <MessageScrollerContent className="p-3">
              {timelineTasks.length ? (
                <MessageScrollerItem key="open-tasks" messageId="open-tasks">
                  <section
                    className="flex flex-col gap-2"
                    aria-label="Открытые задачи"
                  >
                    <h3 className="text-sm font-medium">Открытые задачи</h3>
                    {timelineTasks.map((task) => (
                      <TaskActivity
                        key={task.recordID}
                        task={task}
                        timeZone={timeZone}
                        branches={branches}
                        onSelect={onTaskSelect}
                      />
                    ))}
                  </section>
                </MessageScrollerItem>
              ) : null}
              {older}
              {visibleEvents.map((event) => (
                <MessageScrollerItem key={event.id} messageId={event.id}>
                  <ActivityEvent
                    event={event}
                    recordingScope={recordingScope}
                    timeZone={timeZone}
                    branches={branches}
                    onTaskSelect={onTaskSelect}
                    onNotePinChange={onNotePinChange}
                    onNoteEdit={onNoteEdit}
                  />
                </MessageScrollerItem>
              ))}
              {!timelineTasks.length && !visibleEvents.length ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  История пока пуста
                </p>
              ) : null}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton aria-label="К последнему событию" />
        </MessageScroller>
      </MessageScrollerProvider>
      {noteEditing && selectedNote ? (
        <LeadNoteEditDialog
          note={selectedNote.event}
          context={noteEditing}
          trigger={selectedNote.trigger}
          onClose={() => setSelectedNote(null)}
        />
      ) : null}
      {layout === "workspace" &&
        (nextTaskSection
          ? nextTaskSection(nextTask, remaining)
          : nextTask && (
              <section
                className="flex shrink-0 flex-col gap-2 border-t bg-muted/40 px-3 py-2.5"
                aria-label="Ближайшая задача"
              >
                <h3 className="text-xs font-medium text-muted-foreground">
                  Ближайшая задача
                </h3>
                <TaskActivity
                  task={nextTask}
                  timeZone={timeZone}
                  branches={branches}
                  onSelect={onTaskSelect}
                />
                {remaining}
              </section>
            ))}
    </>
  );
}

export function LeadActivityTimeline({
  leadId,
  onTaskSelect,
  className,
  layout = "timeline",
  awaitingLead = false,
  taskBranchId = "",
  onTaskChanged,
}: {
  leadId: string;
  onTaskSelect?: (task: TaskRecord) => void;
  className?: string;
  layout?: ActivityLayout;
  awaitingLead?: boolean;
  taskBranchId?: string;
  onTaskChanged?: () => void;
}) {
  const { identity, networkId, branchId, timeZone, branches, schema } = useWorkspace();
  const scopeKey = `${identity.userId}:${networkId}:${branchId}:${leadId}:${taskBranchId}`;
  const scopeRef = useRef(scopeKey);
  useLayoutEffect(() => {
    scopeRef.current = scopeKey;
  }, [scopeKey]);
  const result = useSWRInfinite<ActivityPage>(
    getLeadTimelineKey(leadId, networkId),
    fetcher,
    { refreshInterval: 15000, revalidateFirstPage: true },
  );
  const changeNotePin = useLeadNotePin({
    scopeKey,
    userId: identity.userId,
    networkId,
    leadId,
    onChanged: result.mutate,
  });
  if (awaitingLead) return <LoadingState />;
  if (result.error && !result.data)
    return (
      <ErrorState
        error={result.error.message}
        onRetry={() => void result.mutate()}
      />
    );
  if (!result.data) return <LoadingState />;
  const unique = new Map(
    result.data
      .flatMap((page) => page.events)
      .map((event) => [event.id, event]),
  );
  const events = [...unique.values()].sort(
    (a, b) =>
      a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id),
  );
  const openTasks = Array.from(
    new Map(
      (result.data[0]?.openTasks ?? []).map((task) => [
        task.recordID,
        taskFromOpenTask(task),
      ]),
    ).values(),
  );
  const canEditNotes = schema.permissions.actions.includes("WF-03") &&
    schema.permissions.editableModules.includes("leads");
  return (
    <div className={className ?? "min-w-0 rounded-lg border bg-muted/20"}>
      {result.error ? (
        <ErrorState
          error={result.error.message}
          onRetry={() => void result.mutate()}
        />
      ) : null}
      <LeadActivityView
        key={scopeKey}
        pinnedNotes={result.data[0]?.pinnedNotes}
        onNotePinChange={
          result.data[0]?.pinnedNotes &&
          schema.permissions.actions.includes("WF-03")
            ? changeNotePin
            : undefined
        }
        noteEditing={canEditNotes ? {
          scopeKey,
          userId: identity.userId,
          networkId,
          leadId,
          refreshNote: async (noteId) => {
            const updated = await result.mutate();
            const note = { id: `lead_note:${noteId}` };
            return updated?.[0]?.pinnedNotes?.find(({ id }) => id === note.id) ??
              updated?.flatMap(({ events }) => events).find(({ id }) => id === note.id);
          },
        } : undefined}
        recordingScope={networkId ? { leadId, networkId } : undefined}
        events={events}
        openTasks={openTasks}
        branches={branches}
        timeZone={timeZone}
        className={
          layout === "workspace"
            ? "h-[min(50dvh,28rem)] min-h-56 lg:h-auto lg:flex-1"
            : className
              ? "h-full min-h-0"
              : undefined
        }
        layout={layout}
        onTaskSelect={onTaskSelect}
        nextTaskSection={
          layout === "workspace" && onTaskChanged
            ? (task, remaining) => (
                <LeadNextTask
                  key={scopeKey}
                  isCurrent={() => scopeRef.current === scopeKey}
                  leadId={leadId}
                  branchId={taskBranchId}
                  task={task}
                  onSelect={onTaskSelect}
                  onChanged={onTaskChanged}
                >
                  {remaining}
                </LeadNextTask>
              )
            : undefined
        }
        older={
          result.data.at(-1)?.nextCursor ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={result.isValidating}
              onClick={() => void result.setSize(result.size + 1)}
            >
              Предыдущие события
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}
