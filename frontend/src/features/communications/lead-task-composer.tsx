"use client";

import { DateTimePicker } from "@/components/shared/date-time-picker";

import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ReferencePicker } from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ApiError, executeAction, fetcher } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import {
  buildTaskRequest,
  draftFromTask,
  type TaskDraft,
  type TaskRequest,
} from "@/features/tasks/task-request";
import { validTaskIntent } from "@/features/tasks/task-intent";

export function LeadTaskComposer({
  leadId,
  branchId,
  timeZone,
  onSuccess,
}: {
  leadId: string;
  branchId?: string;
  timeZone: string;
  onSuccess: () => void;
}) {
  const workspace = useWorkspace();
  const context = useMemo(() => ({ leadId, branchId }), [branchId, leadId]);
  const scope = useMemo<IntentScope>(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: `WF-13:lead-task:${leadId}:branch:${branchId || "all"}`,
    }),
    [branchId, leadId, workspace.identity.userId, workspace.networkId],
  );
  const scopeSignature = `${scope.userId}:${scope.networkId}:${scope.code}`;
  const generationRef = useRef(0);
  const generationKeyRef = useRef(scopeSignature);
  if (generationKeyRef.current !== scopeSignature) {
    generationKeyRef.current = scopeSignature;
    generationRef.current += 1;
  }
  const scopeGeneration = generationRef.current;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const isCurrentScope = (
    expectedScope: IntentScope = scope,
    expectedGeneration = scopeGeneration,
  ) =>
    aliveRef.current &&
    generationRef.current === expectedGeneration &&
    scopeRef.current.userId === expectedScope.userId &&
    scopeRef.current.networkId === expectedScope.networkId &&
    scopeRef.current.code === expectedScope.code;
  const startingDraft = useMemo(
    () => draftFromTask(undefined, context, timeZone),
    [context, timeZone],
  );
  const [starting] = useState(() => {
    let intent: Intent | null = null;
    let error = "";
    try {
      if (typeof window !== "undefined")
        intent = readIntent(sessionStorage, scope, (request) =>
          validTaskIntent(request, { networkId: workspace.networkId, leadId }),
        );
    } catch (failure) {
      error =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённую задачу";
    }
    return { intent, error };
  });
  const [draft, setDraft] = useState<TaskDraft>(startingDraft);
  const [intent, setIntent] = useState<Intent | null>(starting.intent);
  const [error, setError] = useState(starting.error);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [assigneeError, setAssigneeError] = useState("");
  const [busy, setBusy] = useState(false);
  const [storageBroken, setStorageBroken] = useState(Boolean(starting.error));
  const previousScopeRef = useRef(scopeSignature);
  const scopeChanged = previousScopeRef.current !== scopeSignature;
  const titleId = "lead-task-title";
  const dueId = "lead-task-due";
  const assigneeId = "lead-task-assignee";
  const canWrite = workspace.schema.permissions.actions.includes("WF-13");
  const unknown = intent?.state === "unknown" || storageBroken;
  const readOnly = !canWrite || busy || unknown || scopeChanged;
  const selectedAssignee = useSWR<RecordData>(
    draft.assigneeEmployeeId
      ? `/v1/records/employees/${encodeURIComponent(draft.assigneeEmployeeId)}?networkId=${workspace.networkId}`
      : null,
    fetcher,
    { revalidateOnMount: true },
  );
  const assigneePending = Boolean(
    draft.assigneeEmployeeId &&
    (selectedAssignee.isLoading || selectedAssignee.isValidating),
  );

  useEffect(() => {
    if (previousScopeRef.current === scopeSignature) return;
    previousScopeRef.current = scopeSignature;
    let nextIntent: Intent | null = null;
    let nextError = "";
    try {
      if (typeof window !== "undefined")
        nextIntent = readIntent(sessionStorage, scope, (request) =>
          validTaskIntent(request, { networkId: workspace.networkId, leadId }),
        );
    } catch (failure) {
      nextError =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённую задачу";
    }
    setIntent(nextIntent);
    setError(nextError);
    setStorageBroken(Boolean(nextError));
    setFieldErrors({});
    setAssigneeError("");
    setDraft(draftFromTask(undefined, context, timeZone));
    setBusy(false);
  }, [context, leadId, scope, scopeSignature, timeZone, workspace.networkId]);

  useEffect(() => {
    if (scopeChanged || !draft.assigneeEmployeeId) return;
    if (!isCurrentScope(scope, scopeGeneration)) return;
    if (selectedAssignee.isLoading || selectedAssignee.isValidating) return;
    if (selectedAssignee.error || !selectedAssignee.data) {
      setAssigneeError("Не удалось загрузить ответственного сотрудника");
      return;
    }
    if (
      String(selectedAssignee.data.recordID) !==
      String(draft.assigneeEmployeeId)
    )
      return;
    const userId = String(selectedAssignee.data.user_id ?? "").trim();
    if (!userId) {
      setAssigneeError("У сотрудника нет аккаунта");
      return;
    }
    setAssigneeError("");
    setDraft((current) =>
      current.assignedTo === userId
        ? current
        : { ...current, assignedTo: userId },
    );
  }, [
    draft.assigneeEmployeeId,
    scope,
    scopeGeneration,
    scopeChanged,
    selectedAssignee.data,
    selectedAssignee.error,
    selectedAssignee.isLoading,
    selectedAssignee.isValidating,
  ]);

  async function submit(request: TaskRequest) {
    if (busy || storageBroken || !canWrite) return;
    const requestScope = scope;
    const requestGeneration = scopeGeneration;
    setBusy(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | null = null;
    let persisted = false;
    try {
      operation = prepareIntent(requestScope, request, intent);
      persistIntent(sessionStorage, operation);
      persisted = true;
      setIntent(operation);
      const outcome = await executeAction(
        "WF-13",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (outcome?.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил создание задачи. Повторите сохранённый запрос.",
        );
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      try {
        if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      } catch {
        toast.warning(
          "Задача создана. Старый запрос остался в браузере; его повтор безопасен.",
        );
      }
      setIntent(null);
      setDraft(draftFromTask(undefined, context, timeZone));
      setFieldErrors({});
      setAssigneeError("");
      toast.success("Задача создана");
      onSuccess();
    } catch (failure) {
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      if (!persisted) {
        setStorageBroken(true);
        setError("Браузер не смог сохранить задачу для безопасного повтора.");
      } else {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось создать задачу",
        );
        if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
          const rejected: Intent = { ...operation, state: "rejected" };
          try {
            if (!settleIntent(sessionStorage, operation, "rejected", true))
              return;
            setIntent(rejected);
          } catch {
            setError(
              "Сервер отклонил задачу, а браузер не смог обновить сохранённый запрос.",
            );
          }
        }
      }
    } finally {
      if (isCurrentScope(requestScope, requestGeneration)) setBusy(false);
    }
  }

  function edit<K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) {
    if (readOnly) return;
    setDraft((current) => ({ ...current, [key]: value }));
    setError("");
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function prepare() {
    if (!canWrite || busy || storageBroken || scopeChanged) return;
    if (intent?.state === "unknown") {
      void submit(intent.request as TaskRequest);
      return;
    }
    if (assigneePending) {
      setError("Подождите, пока загрузится ответственный сотрудник");
      return;
    }
    if (assigneeError) {
      setError(assigneeError);
      return;
    }
    const built = buildTaskRequest(draft, undefined, undefined, {
      networkId: workspace.networkId,
      timeZone,
    });
    setFieldErrors(built.errors);
    if (!built.request) {
      setError("Проверьте отмеченные поля");
      return;
    }
    void submit(built.request);
  }

  function selectAssignee(employeeId: string) {
    if (readOnly) return;
    setDraft((current) => ({
      ...current,
      assigneeEmployeeId: employeeId,
      assignedTo: "",
    }));
    setAssigneeError("");
    setError("");
  }

  function forgetIntent() {
    try {
      clearIntent(sessionStorage, scope);
      setIntent(null);
      setStorageBroken(false);
      setError("");
    } catch {
      setError("Браузер не смог удалить сохранённую задачу");
    }
  }

  if (!canWrite)
    return (
      <Alert>
        <AlertTitle>Создание задач недоступно</AlertTitle>
        <AlertDescription>
          У вашей роли нет права создавать задачи.
        </AlertDescription>
      </Alert>
    );
  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        prepare();
      }}
    >
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Задача не создана</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {unknown ? (
        <Alert>
          <AlertTitle>Результат сохранённого запроса неизвестен</AlertTitle>
          <AlertDescription>
            Форма заблокирована. Повтор отправит тот же запрос с прежним ключом.
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy || storageBroken}
                onClick={() =>
                  intent && void submit(intent.request as TaskRequest)
                }
              >
                Повторить запрос
              </Button>
              <Button type="button" variant="ghost" onClick={forgetIntent}>
                Проверил результат — забыть запрос
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      <FieldGroup>
        <Field
          data-invalid={Boolean(fieldErrors.title)}
          data-disabled={readOnly}
        >
          <FieldLabel htmlFor={titleId}>Задача *</FieldLabel>
          <Input
            id={titleId}
            value={draft.title}
            maxLength={200}
            autoComplete="off"
            disabled={readOnly}
            aria-invalid={Boolean(fieldErrors.title)}
            onChange={(event) => edit("title", event.target.value)}
          />
          {fieldErrors.title ? (
            <FieldError>{fieldErrors.title}</FieldError>
          ) : null}
        </Field>
        <Field
          data-invalid={Boolean(fieldErrors.dueAt)}
          data-disabled={readOnly}
        >
          <FieldLabel htmlFor={dueId}>Срок</FieldLabel>
          <DateTimePicker
            timeZone={timeZone}
            id={dueId}
            value={draft.dueAt}
            disabled={readOnly}
            aria-invalid={Boolean(fieldErrors.dueAt)}
            onChange={(value) => edit("dueAt", value)}
          />
          {fieldErrors.dueAt ? (
            <FieldError>{fieldErrors.dueAt}</FieldError>
          ) : null}
        </Field>
        <Field data-invalid={Boolean(assigneeError)} data-disabled={readOnly}>
          <FieldLabel htmlFor={assigneeId}>Ответственный</FieldLabel>
          <ReferencePicker
            module="employees"
            value={draft.assigneeEmployeeId}
            onChange={selectAssignee}
            label="Ответственный"
            id={assigneeId}
            invalid={Boolean(assigneeError)}
            disabled={readOnly}
            filters={{ "filter.status": "active" }}
          />
          {assigneeError ? <FieldError>{assigneeError}</FieldError> : null}
        </Field>
      </FieldGroup>
      <Button
        type="submit"
        className="self-end"
        disabled={readOnly || assigneePending || Boolean(assigneeError)}
      >
        {busy ? (
          <LoaderCircle className="animate-spin" data-icon="inline-start" />
        ) : null}
        {busy ? "Создаём…" : "Добавить задачу"}
      </Button>
    </form>
  );
}
