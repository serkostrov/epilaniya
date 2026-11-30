"use client";

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ApiError, executeAction, fetcher } from "@/lib/api";
import { dateLabel } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  persistIntent,
  prepareIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import {
  taskTimeZoneFor,
  taskTitle,
  type TaskRecord,
} from "@/features/tasks/task-utils";

export function LeadNextTask({
  leadId,
  branchId,
  task,
  onSelect,
  onChanged,
  isCurrent,
  children,
}: {
  leadId: string;
  branchId: string;
  task?: TaskRecord;
  onSelect?: (task: TaskRecord) => void;
  onChanged: () => void;
  isCurrent: () => boolean;
  children?: ReactNode;
}) {
  const workspace = useWorkspace();
  const canWrite = workspace.schema.permissions.actions.includes("WF-13");
  const scope = useMemo<IntentScope>(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: `WF-13:lead-next-task:${leadId}:branch:${branchId || "all"}:selected:${workspace.branchId || "all"}`,
    }),
    [
      workspace.identity.userId,
      workspace.networkId,
      workspace.branchId,
      leadId,
      branchId,
    ],
  );
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [initial] = useState(() => {
    try {
      const intent = readIntent(
        sessionStorage,
        scope,
        (request) =>
          request.mode === "task_save" &&
          typeof request.taskId === "string" &&
          /^[1-9]\d*$/.test(request.taskId) &&
          Number.isSafeInteger(request.expectedRevision) &&
          Number(request.expectedRevision) > 0 &&
          typeof request.done === "boolean" &&
          Object.keys(request).every((key) =>
            [
              "networkId",
              "mode",
              "taskId",
              "expectedRevision",
              "done",
            ].includes(key),
          ),
      );
      return { intent, error: "" };
    } catch (error) {
      return {
        intent: null,
        error:
          error instanceof Error
            ? error.message
            : "Не удалось прочитать сохранённый запрос",
      };
    }
  });
  const [intent, setIntent] = useState<Intent | null>(initial.intent);
  const [error, setError] = useState(initial.error);
  const [storageBroken, setStorageBroken] = useState(Boolean(initial.error));
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [completed, setCompleted] = useState<TaskRecord>();
  const unknown = intent?.state === "unknown";

  async function submit(request: Record<string, unknown>) {
    if (busy.current || !canWrite || storageBroken) return;
    busy.current = true;
    setPending(true);
    setError("");
    let operation: Intent | null = null;
    let persisted = false;
    const wasUnknown = unknown;
    try {
      operation = prepareIntent(scope, request, intent);
      persistIntent(sessionStorage, operation);
      persisted = true;
      setIntent(operation);
      const outcome = await executeAction(
        "WF-13",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (outcome.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил изменение задачи. Повторите запрос.",
        );
      if (!(alive.current && isCurrent())) return;
      if (!settleIntent(sessionStorage, operation, "clear", true))
        throw new Error(
          "Не удалось подтвердить сохранённую операцию. Обновите историю.",
        );
      setIntent(null);
      const saved = outcome.result?.task as TaskRecord | undefined;
      setCompleted(
        operation.request.done === true &&
          saved &&
          saved.recordID === operation.request.taskId &&
          Number.isSafeInteger(saved.revision) &&
          saved.done_at
          ? saved
          : undefined,
      );
      onChanged();
    } catch (failure) {
      if (!(alive.current && isCurrent())) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось изменить задачу",
      );
      if (!persisted) setStorageBroken(true);
      else if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
        try {
          settleIntent(sessionStorage, operation, "rejected", true);
          setIntent({ ...operation, state: "rejected" });
        } catch {
          setStorageBroken(true);
        }
        onChanged();
      }
    } finally {
      if (alive.current && isCurrent()) {
        busy.current = false;
        setPending(false);
      }
    }
  }

  async function undo() {
    if (!completed || busy.current || !canWrite || unknown) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const fresh = await fetcher<TaskRecord>(
        `/v1/records/sales_tasks/${encodeURIComponent(completed.recordID)}?networkId=${encodeURIComponent(scope.networkId)}`,
      );
      if (!(alive.current && isCurrent())) return;
      if (
        fresh.revision !== completed.revision ||
        !fresh.done_at ||
        String(fresh.lead_id ?? "") !== leadId
      )
        throw new Error(
          "Задача изменилась. Обновите историю и откройте задачу.",
        );
      busy.current = false;
      await submit({
        networkId: scope.networkId,
        mode: "task_save",
        taskId: fresh.recordID,
        expectedRevision: fresh.revision,
        done: false,
      });
    } catch (failure) {
      if (alive.current && isCurrent()) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось проверить задачу",
        );
        onChanged();
      }
    } finally {
      if (alive.current && isCurrent()) {
        busy.current = false;
        setPending(false);
      }
    }
  }

  const visibleTask = task?.recordID === completed?.recordID ? undefined : task;
  if (!visibleTask && !completed && !unknown && !error && !children)
    return null;
  return (
    <section
      className="flex shrink-0 flex-col gap-2 border-t bg-muted/40 px-3 py-2.5"
      aria-label="Ближайшая задача"
    >
      {visibleTask ? (
        <>
          <h3 className="text-xs font-medium text-muted-foreground">
            Ближайшая задача
          </h3>
          <div className="flex min-w-0 items-start gap-3 rounded-lg border bg-card px-3 py-2 text-sm">
            <Checkbox
              className="mt-0.5 size-5 rounded-full"
              aria-label={`Завершить задачу «${taskTitle(visibleTask)}»`}
              checked={false}
              disabled={
                !canWrite || pending || Boolean(unknown) || storageBroken
              }
              onCheckedChange={(checked) => {
                if (checked === true)
                  void submit({
                    networkId: scope.networkId,
                    mode: "task_save",
                    taskId: visibleTask.recordID,
                    expectedRevision: visibleTask.revision,
                    done: true,
                  });
              }}
            />
            <div className="flex min-w-0 flex-col gap-1">
              <Button
                type="button"
                variant="ghost"
                className="h-auto justify-start px-0 text-left whitespace-normal"
                disabled={!onSelect}
                onClick={() => onSelect?.(visibleTask)}
              >
                {taskTitle(visibleTask)}
              </Button>
              <span className="text-xs text-muted-foreground">
                {visibleTask.due_at
                  ? `Срок: ${dateLabel(visibleTask.due_at, taskTimeZoneFor(visibleTask, workspace.branches, workspace.timeZone), true)}`
                  : "Без срока"}
              </span>
            </div>
          </div>
        </>
      ) : null}
      {children}
      {completed && !unknown ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm">
            Задача выполнена
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canWrite || pending || storageBroken}
            onClick={() => void undo()}
          >
            Отменить завершение
          </Button>
        </div>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {unknown ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canWrite || pending || storageBroken}
          onClick={() => void submit(intent.request)}
        >
          Повторить сохранённый запрос
        </Button>
      ) : null}
    </section>
  );
}
