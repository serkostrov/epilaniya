"use client";

import { readScheduleIntent } from "./employee-schedule-intent";
import { useEffect, useRef, useState } from "react";
import { ApiError, executeAction } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { ErrorState } from "@/components/shared/async-state";
import {
  persistIntent,
  prepareIntent,
  canonical,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import {
  confirmedScheduleRemoval,
  type ScheduleContext,
  type ScheduleRemovalRequest,
} from "./employee-schedule-model";

type Props = {
  context: ScheduleContext;
  request: ScheduleRemovalRequest;
  onClose: () => void;
  onSaved: () => void;
  onRefresh: () => void;
  title?: string;
  intervalLabel?: string;
  isBreak?: boolean;
};
export function EmployeeScheduleRemovalDialog({
  context,
  request,
  onClose,
  onSaved,
  onRefresh,
  title,
  intervalLabel,
  isBreak,
}: Props) {
  const scope = {
    userId: context.userId,
    networkId: context.networkId,
    code: "WF-04",
  };
  const contextIdentity = canonical([context, request]);
  const contextRef = useRef(contextIdentity);
  const contextGeneration = useRef(0);
  if (contextRef.current !== contextIdentity) {
    contextRef.current = contextIdentity;
    contextGeneration.current += 1;
  }
  const [restored] = useState(() => {
    try {
      const previous = readScheduleIntent(sessionStorage, scope);
      if (
        previous?.state === "unknown" &&
        (previous.request.mode !== "work_interval_delete" ||
          previous.request.branchId !== context.branchId ||
          previous.request.employeeId !== context.employeeId ||
          canonical(previous.request.intervals) !==
            canonical(request.intervals))
      )
        return {
          intent: null,
          error:
            "Сначала подтвердите результат незавершённого действия в исходной форме.",
        };
      return {
        intent: previous?.state === "unknown" ? previous : null,
        error: "",
      };
    } catch (error) {
      return { intent: null, error: (error as Error).message };
    }
  });
  const [intent, setIntent] = useState<Intent | null>(restored.intent);
  const [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const alive = useRef(true),
    busy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const unknownContextError =
    intent?.state === "unknown" &&
    (intent.userId !== scope.userId ||
      intent.networkId !== scope.networkId ||
      intent.code !== scope.code ||
      intent.request.branchId !== context.branchId ||
      intent.request.employeeId !== context.employeeId ||
      canonical(intent.request) !== canonical(request))
      ? "Сначала подтвердите результат незавершённого действия в исходной форме."
      : "";
  const restoreError = restored.error || unknownContextError;
  const effectiveRequest =
    intent?.state === "unknown"
      ? (intent.request as ScheduleRemovalRequest)
      : request;
  async function remove() {
    if (busy.current || restoreError || conflict) return;
    busy.current = true;
    setPending(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    const requestGeneration = contextGeneration.current;
    const isCurrentRequest = () =>
      alive.current &&
      contextGeneration.current === requestGeneration &&
      contextRef.current === contextIdentity;
    let operation: Intent | null = null;
    try {
      operation = prepareIntent(scope, effectiveRequest, intent);
      if (!wasUnknown && isBreak)
        operation = { ...operation, presentation: "schedule-break-removal" };
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const result = await executeAction(
        "WF-04",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (
        !confirmedScheduleRemoval(
          result,
          operation.request as ScheduleRemovalRequest,
        )
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Результат не подтверждён. Повторите тот же запрос.",
        );
      if (!isCurrentRequest()) return;
      if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      if (!alive.current) return;
      onSaved();
      onClose();
    } catch (failure) {
      if (!isCurrentRequest()) return;
      const unresolved = retainsUnresolvedIntent(failure, wasUnknown);
      if (operation && !unresolved) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          if (!settleIntent(sessionStorage, operation, "rejected", true))
            return;
          if (alive.current) setIntent(rejected);
        } catch {
          if (alive.current) setIntent(operation);
        }
      }
      if (alive.current) {
        setError((failure as Error).message);
        setConflict(
          !unresolved && failure instanceof ApiError &&
            ["REVISION_CONFLICT", "NOT_FOUND"].includes(failure.code),
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={!pending}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {intent?.state === "unknown"
              ? isBreak
                ? "Удалить перерыв"
                : "Повторить удаление интервалов"
              : (title ?? "Удалить рабочие дни?")}
          </DialogTitle>
        </DialogHeader>
        {restoreError || error ? (
          <ErrorState
            title={
              intent?.state === "unknown" || restoreError
                ? "Результат удаления не подтверждён"
                : "Интервалы не удалены"
            }
            error={restoreError || error}
          />
        ) : null}
        <span>
          {intervalLabel ?? "Интервалов работы, перерывов и онлайн-блокировок"}:{" "}
          {effectiveRequest.intervals.length}
        </span>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            Отмена
          </Button>
          {conflict ? (
            <Button
              onClick={() => {
                onRefresh();
                onClose();
              }}
            >
              Перечитать расписание
            </Button>
          ) : (
            <Button
              variant="destructive"
              disabled={pending || !!restoreError}
              onClick={() => {
                void remove();
              }}
            >
              {pending
                ? "Удаляем…"
                : intent?.state === "unknown"
                  ? "Повторить тот же запрос"
                  : isBreak
                    ? "Удалить перерыв"
                    : "Удалить интервалы"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
