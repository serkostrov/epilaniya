"use client";

import { DateTimePicker } from "@/components/shared/date-time-picker";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ApiError, executeAction, fetcher, recordPath } from "@/lib/api";
import { loadBookingRecords } from "@/features/commands/booking-services-loader";
import { recordLabel } from "@/lib/format";
import {
  ReferenceLabel,
  ReferencePicker,
} from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { RecordData, RecordPage } from "@/lib/types";
import {
  clearIntent,
  intentStorageKey,
  persistIntent,
  prepareIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import { taskTimeZoneFor, type TaskRecord } from "./task-utils";
import {
  buildTaskRequest,
  draftFromTask,
  taskAssigneeBranches,
  type TaskDraft,
  type TaskRequest,
} from "./task-request";
import { readTaskIntent, taskIntentCode } from "./task-intent";

export type TaskContext = {
  leadId?: string;
  clientId?: string;
  branchId?: string;
};

function relationLabel(task: TaskRecord | undefined, draft: TaskDraft) {
  const leadId = String(task?.lead_id ?? draft.leadId ?? "");
  const clientId = String(task?.client_id ?? draft.clientId ?? "");
  return { leadId, clientId };
}

export function TaskSheet({
  task,
  context,
  open,
  onOpenChange,
  onChanged,
}: {
  task?: TaskRecord;
  context?: TaskContext;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged?: () => void;
}) {
  const workspace = useWorkspace();
  const taskKey =
    task?.recordID ?? `new:${context?.leadId ?? context?.clientId ?? "any"}`;
  const pageBranchId = context?.branchId ?? workspace.branchId;
  const draftContext = useMemo(
    () => ({ ...context, branchId: pageBranchId }),
    [context, pageBranchId],
  );
  const initialTimeZone = taskTimeZoneFor(
    task,
    workspace.branches,
    workspace.timeZone,
    pageBranchId,
  );
  const scopeCode = taskIntentCode(taskKey, Boolean(task), pageBranchId);
  const scope = useMemo<IntentScope>(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: scopeCode,
    }),
    [scopeCode, workspace.identity.userId, workspace.networkId],
  );
  const oldBranchId = task ? task.branch_id || pageBranchId : undefined;
  const legacyScope = useMemo(
    () =>
      oldBranchId
        ? { ...scope, code: `WF-13:task:${taskKey}:branch:${oldBranchId}` }
        : undefined,
    [scope, oldBranchId, taskKey],
  );
  const intentContext = useMemo(
    () => ({
      networkId: workspace.networkId,
      taskId: task?.recordID,
      taskHasLead: Boolean(task?.lead_id),
      leadId: task ? undefined : context?.leadId,
      clientId: task ? undefined : context?.clientId,
    }),
    [
      context?.clientId,
      context?.leadId,
      task?.recordID,
      task?.lead_id,
      workspace.networkId,
    ],
  );
  const scopeSignature = JSON.stringify([
    scope.userId,
    scope.networkId,
    scope.code,
    pageBranchId,
  ]);
  const generationRef = useRef(0);
  const generationKeyRef = useRef(scopeSignature);
  if (generationKeyRef.current !== scopeSignature) {
    generationKeyRef.current = scopeSignature;
    generationRef.current += 1;
  }
  const scopeGeneration = generationRef.current;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  // Render-time assignment makes the latest scope visible to an in-flight request
  // before effects run after a branch, network, user, or task change.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const isCurrentScope = (
    expectedScope: IntentScope = scope,
    expectedGeneration = scopeGeneration,
  ) =>
    aliveRef.current &&
    generationRef.current === expectedGeneration &&
    scopeRef.current.userId === expectedScope.userId &&
    scopeRef.current.networkId === expectedScope.networkId &&
    scopeRef.current.code === expectedScope.code;
  const latest = useSWR<TaskRecord>(
    task
      ? [
          `/v1/records/sales_tasks/${task.recordID}?networkId=${workspace.networkId}`,
          scopeSignature,
        ]
      : null,
    ([path]) => fetcher(path),
    { revalidateOnMount: true },
  );
  const [starting] = useState(() => {
    let intent: Intent | null = null;
    let storageError = "";
    try {
      if (typeof window !== "undefined")
        intent = readTaskIntent(
          sessionStorage,
          scope,
          intentContext,
          legacyScope,
        );
    } catch (error) {
      storageError =
        error instanceof Error
          ? error.message
          : "Не удалось прочитать сохранённый запрос";
    }
    return {
      intent,
      storageError,
      draft: draftFromTask(task, draftContext, initialTimeZone),
    };
  });
  const [draft, setDraft] = useState<TaskDraft>(starting.draft);
  const [baseline, setBaseline] = useState<TaskRecord | undefined>(task);
  const [dirty, setDirty] = useState<Set<keyof TaskDraft>>(() => new Set());
  const [intent, setIntent] = useState<Intent | null>(starting.intent);
  const [storageBroken, setStorageBroken] = useState(
    Boolean(starting.storageError),
  );
  const [error, setError] = useState(starting.storageError);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [revisionError, setRevisionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [assigneeError, setAssigneeError] = useState("");
  const previousScopeSignatureRef = useRef(scopeSignature);
  const scopeChanged = previousScopeSignatureRef.current !== scopeSignature;
  const titleId = useId();
  const dueId = useId();
  const assigneeId = useId();
  const branchFieldId = useId();
  const unknown = intent?.state === "unknown" || storageBroken;
  const canWrite = workspace.schema.permissions.actions.includes("WF-13");
  const readOnly = !canWrite || pending || unknown || scopeChanged;
  const assigneeLookup = useSWR<RecordPage>(
    !scopeChanged && draft.assignedTo && !draft.assigneeEmployeeId
      ? [
          recordPath("employees", workspace.networkId, {
            limit: 1,
            "filter.user_id": draft.assignedTo,
            "filter.status": "active",
          }),
          scopeSignature,
        ]
      : null,
    ([path]) => fetcher(path),
    { revalidateOnMount: true },
  );
  const selectedAssignee = useSWR<RecordData>(
    !scopeChanged && draft.assigneeEmployeeId
      ? [
          `/v1/records/employees/${encodeURIComponent(draft.assigneeEmployeeId)}?networkId=${workspace.networkId}`,
          scopeSignature,
        ]
      : null,
    ([path]) => fetcher(path),
    { revalidateOnMount: true },
  );
  const assigneePending = Boolean(
    (draft.assignedTo &&
      !draft.assigneeEmployeeId &&
      (assigneeLookup.isLoading || assigneeLookup.isValidating)) ||
    (draft.assigneeEmployeeId &&
      (selectedAssignee.isLoading || selectedAssignee.isValidating)),
  );
  const currentTask = baseline ?? task;
  const canSelectBranch = !currentTask
    ? !draft.leadId
    : !currentTask.lead_id && !currentTask.branch_id;
  const canReadAssignments =
    !workspace.schema.permissions.readableModules ||
    workspace.schema.permissions.readableModules.includes("employee_branches");
  const assignments = useSWR(
    canReadAssignments &&
      canSelectBranch &&
      draft.assigneeEmployeeId &&
      !scopeChanged
      ? ([
          "task-assignee-branches",
          scopeSignature,
          draft.assigneeEmployeeId,
          workspace.schema.actor,
          workspace.schema.permissions,
        ] as const)
      : null,
    ([, , employeeId]) =>
      loadBookingRecords({
        module: "employee_branches",
        networkId: workspace.networkId,
        filters: { "filter.employee_id": employeeId, "filter.active": "true" },
      }),
    { revalidateOnMount: true, keepPreviousData: false },
  );
  const availableBranches = workspace.branches.filter(
    (branch) => branch.active !== false,
  );
  const assignedBranches =
    assignments.data && !assignments.error
      ? taskAssigneeBranches(
          availableBranches,
          assignments.data,
          draft.assigneeEmployeeId,
        )
      : undefined;
  const branchOptions = assignedBranches ?? availableBranches;
  const branchId =
    draft.branchId === undefined && !task && assignedBranches?.length === 1
      ? assignedBranches[0].recordID
      : draft.branchId;
  const taskTimeZone =
    task || !canSelectBranch
      ? initialTimeZone
      : taskTimeZoneFor(
          undefined,
          availableBranches,
          workspace.timeZone,
          branchId ?? undefined,
        );
  const branchUnavailable = Boolean(
    branchId && !branchOptions.some((branch) => branch.recordID === branchId),
  );
  const branchError =
    canSelectBranch && branchUnavailable
      ? "Выберите доступный филиал для ответственного"
      : fieldErrors.branchId;

  useEffect(() => {
    if (previousScopeSignatureRef.current === scopeSignature) return;
    previousScopeSignatureRef.current = scopeSignature;
    let nextIntent: Intent | null = null;
    let storageError = "";
    try {
      if (typeof window !== "undefined")
        nextIntent = readTaskIntent(
          sessionStorage,
          scope,
          intentContext,
          legacyScope,
        );
    } catch (failure) {
      storageError =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённый запрос";
    }
    setIntent(nextIntent);
    setStorageBroken(Boolean(storageError));
    setError(storageError);
    setFieldErrors({});
    setConflict(false);
    setRevisionError("");
    setAssigneeError("");
    setBusy(false);
    setPending(false);
    setDirty(new Set());
    setBaseline(task);
    setDraft(draftFromTask(task, draftContext, initialTimeZone));
  }, [
    draftContext,
    scope,
    scopeSignature,
    task,
    initialTimeZone,
    intentContext,
    legacyScope,
  ]);

  useEffect(() => {
    if (scopeChanged || !draft.assignedTo || draft.assigneeEmployeeId) return;
    if (!isCurrentScope(scope, scopeGeneration)) return;
    if (assigneeLookup.isLoading || assigneeLookup.isValidating) return;
    if (assigneeLookup.error) {
      setAssigneeError("Не удалось загрузить ответственного сотрудника");
      return;
    }
    const employee = assigneeLookup.data?.records[0];
    if (!employee) {
      setAssigneeError("Ответственный сотрудник недоступен");
      return;
    }
    setDraft((current) =>
      current.assigneeEmployeeId === employee.recordID
        ? current
        : { ...current, assigneeEmployeeId: employee.recordID },
    );
    setAssigneeError("");
  }, [
    assigneeLookup.data,
    assigneeLookup.error,
    assigneeLookup.isLoading,
    assigneeLookup.isValidating,
    draft.assignedTo,
    draft.assigneeEmployeeId,
    scope,
    scopeGeneration,
    scopeSignature,
    scopeChanged,
  ]);

  useEffect(() => {
    if (scopeChanged) return;
    if (!draft.assigneeEmployeeId) {
      setAssigneeError("");
      return;
    }
    if (!isCurrentScope(scope, scopeGeneration)) return;
    if (selectedAssignee.isLoading || selectedAssignee.isValidating) return;
    if (selectedAssignee.error || !selectedAssignee.data) {
      setAssigneeError("Не удалось загрузить ответственного сотрудника");
      return;
    }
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
    selectedAssignee.data,
    selectedAssignee.error,
    selectedAssignee.isLoading,
    selectedAssignee.isValidating,
    scope,
    scopeGeneration,
    scopeSignature,
    scopeChanged,
  ]);

  useEffect(() => {
    if (
      scopeChanged ||
      !latest.data ||
      latest.isLoading ||
      latest.isValidating ||
      dirty.size ||
      !isCurrentScope(scope, scopeGeneration)
    )
      return;
    setBaseline(latest.data);
    setDraft(draftFromTask(latest.data, draftContext, initialTimeZone));
  }, [
    draftContext,
    dirty.size,
    latest.data,
    latest.isLoading,
    latest.isValidating,
    scope,
    scopeGeneration,
    scopeSignature,
    scopeChanged,
    initialTimeZone,
  ]);

  function edit<K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) {
    if (readOnly) return;
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty((current) => new Set(current).add(key));
    setError("");
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[key];
      if (key === "leadId" || key === "clientId") delete next.relation;
      if (key === "assigneeEmployeeId") delete next.branchId;
      return next;
    });
    setConflict(false);
  }

  const isSheetIntent = (value: Intent) =>
    value.userId === scope.userId &&
    value.networkId === scope.networkId &&
    (value.code === scope.code || value.code === legacyScope?.code);

  async function submit(request: TaskRequest) {
    if (busy || storageBroken || !canWrite || scopeChanged) return;
    if (intent && !isSheetIntent(intent)) {
      setError(
        "Сохранённый запрос относится к другому контексту. Закройте форму и откройте её снова.",
      );
      return;
    }
    const requestScope = scope;
    const requestGeneration = scopeGeneration;
    setBusy(true);
    setPending(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | null = null;
    let persisted = false;
    try {
      operation = prepareIntent(intent ?? scope, request, intent);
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
          "Сервер не подтвердил сохранение задачи. Повторите сохранённый запрос.",
        );
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      try {
        if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      } catch {
        toast.warning(
          "Задача сохранена. Старый запрос остался в браузере; его повтор безопасен.",
        );
      }
      setIntent(null);
      toast.success(task ? "Задача обновлена" : "Задача создана");
      try {
        onChanged?.();
      } catch {
        toast.info("Обновите список, чтобы увидеть результат");
      }
      onOpenChange(false);
    } catch (failure) {
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      if (!persisted) {
        setStorageBroken(true);
        setError(
          "Браузер не смог сохранить запрос для безопасного повтора. Освободите локальное хранилище и повторите.",
        );
      } else {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить задачу",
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
      if (failure instanceof ApiError) {
        setConflict(failure.code === "REVISION_CONFLICT");
        if (typeof failure.details?.field === "string")
          setFieldErrors({ [failure.details.field]: failure.message });
      }
    } finally {
      if (isCurrentScope(requestScope, requestGeneration)) {
        setBusy(false);
        setPending(false);
      }
    }
  }

  function prepare() {
    if (!canWrite || pending || storageBroken || scopeChanged) return;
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
    if (canSelectBranch && (assignments.isLoading || branchUnavailable)) return;
    const built = buildTaskRequest({ ...draft, branchId }, task, baseline, {
      networkId: workspace.networkId,
      timeZone: taskTimeZone,
    });
    setFieldErrors(built.errors);
    if (!built.request) {
      setError("Проверьте отмеченные поля");
      return;
    }
    void submit(built.request);
  }

  async function refreshRevision() {
    setRevisionError("");
    const requestScope = scope;
    const requestGeneration = scopeGeneration;
    try {
      const fresh = await latest.mutate();
      if (!fresh) throw new Error("Сервер не вернул текущую версию задачи");
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      setBaseline(fresh);
      setConflict(false);
      setError("");
    } catch (failure) {
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      setRevisionError(
        failure instanceof Error
          ? failure.message
          : "Не удалось перечитать текущую версию",
      );
    }
  }

  function forgetIntent() {
    if (scopeChanged) return;
    if (intent && !isSheetIntent(intent)) {
      setError(
        "Сохранённый запрос относится к другому контексту и не был удалён.",
      );
      return;
    }
    try {
      const storedScope =
        intent ??
        (legacyScope && !sessionStorage.getItem(intentStorageKey(scope))
          ? legacyScope
          : scope);
      clearIntent(sessionStorage, storedScope);
      setIntent(null);
      setStorageBroken(false);
      setError("");
    } catch {
      setError("Браузер не смог удалить сохранённый запрос");
    }
  }

  function selectAssignee(employeeId: string) {
    if (readOnly) return;
    edit("assigneeEmployeeId", employeeId);
    edit("assignedTo", "");
    setAssigneeError("");
  }

  const relation = relationLabel(task, draft);
  const fixedRelation = Boolean(context?.leadId || context?.clientId);
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <FormSheetContent
        className="overflow-y-auto"
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <SheetHeader className="border-b">
          <SheetTitle>{task ? "Задача" : "Новая задача"}</SheetTitle>
        </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col gap-6 px-6 pb-8"
          onSubmit={(event) => {
            event.preventDefault();
            prepare();
          }}
        >
          {!canWrite ? (
            <Alert>
              <AlertTitle>Изменение задач недоступно</AlertTitle>
              <AlertDescription>
                У вашей роли нет доступа к изменению задач.
              </AlertDescription>
            </Alert>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>Задача не сохранена</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {unknown ? (
            <Alert>
              <AlertTitle>Результат сохранённого запроса неизвестен</AlertTitle>
              <AlertDescription>
                <p>
                  Форма заблокирована. Повтор отправит тот же запрос с прежним
                  ключом.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending || storageBroken}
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
          {conflict ? (
            <Alert>
              <AlertTitle>Задача изменена другим сотрудником</AlertTitle>
              <AlertDescription>
                <p>
                  Перечитайте текущую версию. Введённые значения сохранятся для
                  проверки.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void refreshRevision()}
                >
                  Прочитать текущую версию
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {revisionError ? (
            <Alert variant="destructive">
              <AlertTitle>Текущая версия недоступна</AlertTitle>
              <AlertDescription>{revisionError}</AlertDescription>
            </Alert>
          ) : null}

          <section
            className="flex flex-col gap-3"
            aria-labelledby={`${titleId}-relation`}
          >
            <h2 id={`${titleId}-relation`} className="font-medium">
              Связь
            </h2>
            {task || fixedRelation ? (
              <dl className="flex flex-col gap-2 text-sm">
                {relation.leadId ? (
                  <div className="flex flex-wrap gap-2">
                    <dt className="text-muted-foreground">Сделка</dt>
                    <dd>
                      <Link
                        className="font-medium underline-offset-4 hover:underline"
                        href={`/leads?leadId=${encodeURIComponent(relation.leadId)}`}
                      >
                        <ReferenceLabel
                          module="leads"
                          value={relation.leadId}
                        />
                      </Link>
                    </dd>
                  </div>
                ) : null}
                {relation.clientId ? (
                  <div className="flex flex-wrap gap-2">
                    <dt className="text-muted-foreground">Клиент</dt>
                    <dd>
                      <Link
                        className="font-medium underline-offset-4 hover:underline"
                        href={`/clients/${encodeURIComponent(relation.clientId)}`}
                      >
                        <ReferenceLabel
                          module="clients"
                          value={relation.clientId}
                        />
                      </Link>
                    </dd>
                  </div>
                ) : null}
                {!relation.leadId && !relation.clientId ? (
                  <dd className="text-muted-foreground">Связь не указана</dd>
                ) : null}
              </dl>
            ) : (
              <FieldGroup className={formFieldGrid}>
                <Field
                  data-invalid={Boolean(fieldErrors.relation)}
                  data-disabled={readOnly}
                >
                  <FieldLabel htmlFor={`${titleId}-lead`}>Сделка</FieldLabel>
                  <ReferencePicker
                    module="leads"
                    value={draft.leadId}
                    onChange={(value) => edit("leadId", value)}
                    label="Сделка"
                    id={`${titleId}-lead`}
                    invalid={Boolean(fieldErrors.relation)}
                    disabled={readOnly}
                  />
                </Field>
                <Field
                  data-invalid={Boolean(fieldErrors.relation)}
                  data-disabled={readOnly}
                >
                  <FieldLabel htmlFor={`${titleId}-client`}>Клиент</FieldLabel>
                  <ReferencePicker
                    module="clients"
                    value={draft.clientId}
                    onChange={(value) => edit("clientId", value)}
                    label="Клиент"
                    id={`${titleId}-client`}
                    invalid={Boolean(fieldErrors.relation)}
                    disabled={readOnly}
                  />
                  {fieldErrors.relation ? (
                    <FieldError>{fieldErrors.relation}</FieldError>
                  ) : null}
                </Field>
              </FieldGroup>
            )}
          </section>

          <FieldGroup className={formFieldGrid}>
            <Field
              data-invalid={Boolean(fieldErrors.title)}
              data-disabled={readOnly}
            >
              <FieldLabel htmlFor={titleId}>Задача *</FieldLabel>
              <Input
                id={titleId}
                value={draft.title}
                onChange={(event) => edit("title", event.target.value)}
                aria-invalid={Boolean(fieldErrors.title)}
                disabled={readOnly}
                maxLength={200}
                autoComplete="off"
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
                timeZone={taskTimeZone}
                id={dueId}
                value={draft.dueAt}
                onChange={(value) => edit("dueAt", value)}
                aria-invalid={Boolean(fieldErrors.dueAt)}
                disabled={readOnly}
              />
              {fieldErrors.dueAt ? (
                <FieldError>{fieldErrors.dueAt}</FieldError>
              ) : null}
            </Field>
            <Field
              data-invalid={Boolean(assigneeError)}
              data-disabled={readOnly}
            >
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
            {canSelectBranch ? (
              <Field
                data-invalid={Boolean(branchError)}
                data-disabled={readOnly}
              >
                <FieldLabel htmlFor={branchFieldId}>Филиал</FieldLabel>
                <NativeSelect
                  id={branchFieldId}
                  className="w-full"
                  value={branchId === null ? "network" : (branchId ?? "")}
                  disabled={readOnly || assignments.isLoading}
                  aria-invalid={Boolean(branchError)}
                  aria-describedby={
                    branchError ? `${branchFieldId}-error` : undefined
                  }
                  onChange={(event) => {
                    const value = event.target.value;
                    edit(
                      "branchId",
                      value === "network" ? null : value || undefined,
                    );
                  }}
                >
                  <NativeSelectOption value="" disabled={!task}>
                    {assignments.isLoading
                      ? "Загрузка…"
                      : task
                        ? "Без филиала"
                        : "Выберите филиал"}
                  </NativeSelectOption>
                  {branchUnavailable && branchId ? (
                    <NativeSelectOption value={branchId} disabled>
                      {String(
                        availableBranches.find(
                          (branch) => branch.recordID === branchId,
                        )?.name ?? "Филиал недоступен",
                      )}
                    </NativeSelectOption>
                  ) : null}
                  {branchOptions.map((branch) => (
                    <NativeSelectOption
                      key={branch.recordID}
                      value={branch.recordID}
                    >
                      {recordLabel(branch)}
                    </NativeSelectOption>
                  ))}
                  {!task ? (
                    <NativeSelectOption value="network">
                      Вся сеть
                    </NativeSelectOption>
                  ) : null}
                </NativeSelect>
                {branchError ? (
                  <FieldError id={`${branchFieldId}-error`}>
                    {branchError}
                  </FieldError>
                ) : null}
                {assignments.error ? (
                  <FieldError>
                    Не удалось загрузить филиалы ответственного.
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => void assignments.mutate()}
                    >
                      Повторить
                    </Button>
                  </FieldError>
                ) : null}
              </Field>
            ) : null}
            {task ? (
              <Field orientation="horizontal" data-disabled={readOnly}>
                <Checkbox
                  id={`${titleId}-done`}
                  checked={draft.done}
                  onCheckedChange={(value) => edit("done", value === true)}
                  disabled={readOnly}
                />
                <FieldLabel htmlFor={`${titleId}-done`}>Выполнена</FieldLabel>
              </Field>
            ) : null}
          </FieldGroup>
          <SheetFooter className="mt-auto -mx-6 border-t px-6">
            <Button
              type="submit"
              disabled={
                readOnly ||
                Boolean(conflict) ||
                !canWrite ||
                assigneePending ||
                Boolean(assigneeError) ||
                (canSelectBranch &&
                  (assignments.isLoading || branchUnavailable))
              }
            >
              {pending ? (
                <LoaderCircle
                  className="animate-spin"
                  data-icon="inline-start"
                />
              ) : null}
              {pending ? "Сохраняем…" : "Сохранить задачу"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Закрыть
            </Button>
          </SheetFooter>
        </form>
      </FormSheetContent>
    </Sheet>
  );
}
