"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
} from "react";
import { ClientWorkspaceContent } from "@/features/pages/client-workspace";
import { LeadTransitionDialog } from "@/features/leads/lead-transition-dialog";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { ApiError, api, executeAction } from "@/lib/api";
import { money } from "@/lib/format";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldLabel, FieldGroup } from "@/components/ui/field";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/shared/async-state";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import { useValidationFocus } from "@/components/shared/use-validation-focus";
import {
  ReferenceLabel,
  ReferencePicker,
} from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  canRunGenericCommand,
  initialRequest,
  needsReview,
  revisionTarget,
} from "./catalog";
import useSWR from "swr";
import {
  applyIncomeCategoryDefault,
  commandIncomeCategoryPurpose,
  commandIncomeCategoryScope,
  incomeCategoryDraftEdit,
  initialIncomeCategorySelection,
  loadIncomeCategoryDefault,
  loadUnknownBookingSource,
  type IncomeCategorySnapshot,
} from "./schema-defaults";
import {
  buildRequest,
  effectiveSchema,
  bookingDraftChange,
  describeErrors,
  requestToDraft,
  type Draft,
  type FieldErrors,
} from "./schema-model";
import {
  canonical,
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "./intent";
import { SchemaFields } from "./schema-fields";
import { BookingClientFields } from "./booking-client-fields";
import { CommandSummary } from "./command-summary";
import { currentCommandOutcome } from "./command-outcome";
import {
  restoreCommandIntent,
  buildVisitStatusCorrection,
} from "./booking-intent";
import { CommandResult } from "./command-result";
import { StaffFailedIntentNotice } from "./staff-failed-intent-notice";
import {
  commandStatusJSON,
  createStaffFailedIntentRecovery,
  staffFormIdentity,
  type StaffRecoveryCurrent,
} from "./staff-failed-intent";
import { keepsResult } from "./result-model";
import {
  clientFromOutcome,
  createdReferenceRecord,
  type ReferenceCreateContext,
} from "@/features/records/reference-create";
import {
  commandIntentInContext,
  withCommandIntentContext,
} from "./booking-client-context";

type Props = {
  code: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial?: Draft;
  titleOverride?: string;
  requiresReason?: boolean;
  onSuccess?: () => void;
  onRevisionConflictReload?: () => void;
  onResult?: (outcome: ActionOutcome) => void;
  presentation?: "inline-client";
  contextKey?: string;
  onSelectExistingClient?: (record: RecordData | undefined) => void;
  bookingBranchId?: string;
  bookingClientSelectedId?: string;
  onOperationLock?: (locked: boolean) => void;
  fixedVisitCancellation?: boolean;
  fixedFields?: Draft;
};
export function CommandDialog(props: Props) {
  const workspace = useWorkspace();
  if (!props.open) return null;
  const workflow = workspace.schema.workflows.find(
    (item) => item.code === props.code,
  );
  if (!workflow || !canRunGenericCommand(workspace.schema, props.code))
    return (
      <Sheet open onOpenChange={props.onOpenChange}>
        <SheetContent className="w-full overflow-y-auto overscroll-contain sm:max-w-md">
          <SheetHeader>
            <SheetTitle>Действие недоступно</SheetTitle>
            <SheetDescription>
              У вашей роли нет доступа к этому процессу.
            </SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>
    );
  if (props.code === "WF-01" && props.initial?.clientId && typeof window !== "undefined") {
    let retained = true;
    try { retained = Boolean(readIntent(sessionStorage, {userId:workspace.identity.userId,networkId:workspace.networkId,code:props.code,
        }),
      ); } catch { /* Generic session reports blocked storage. */ }
    if (!retained) return (
        <Dialog open onOpenChange={props.onOpenChange}><DialogContent scrollMode="custom"
      aria-describedby={undefined} className="flex h-[min(900px,94dvh)] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1400px]">
      <DialogHeader className="px-6 py-4 pr-14"><DialogTitle>Редактировать клиента</DialogTitle></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 sm:px-6"><ClientWorkspaceContent clientId={String(props.initial.clientId)} initialTab="profile" onUpdated={props.onSuccess} onBack={()=>props.onOpenChange(false)} backLabel="Закрыть" /></div>
    </DialogContent></Dialog>
      );
  }
  if (props.code === "WF-03" && props.initial?.stateId && !props.initial?.mode)
    return (
      <LeadTransitionDialog
        initial={props.initial}
        onOpenChange={props.onOpenChange}
        onSuccess={props.onSuccess}
      />
    );
  return (
    <CommandSession
      key={JSON.stringify([
        workspace.identity.userId,
        workspace.networkId,
        workspace.branchId,
        props.code,
        ["WF-01", "WF-04", "WF-05", "WF-07", "WF-08", "WF-09", "WF-11",
        ].includes(
          props.code)
          ? props.initial
          : undefined,
        workspace.schema.actor,
        workspace.schema.permissions,
        workflow.inputSchema,
        props.contextKey,
        props.fixedFields,
        staffFormIdentity(props.code, props.initial ?? {}),
      ])}
      {...props}
      inputSchema={workflow.inputSchema}
      title={
        props.titleOverride ??
        (props.code === "WF-08"
          ? "Продажа и оплата"
          : props.code === "WF-09"
            ? "Принять оплату"
            : workflow.title)
      }
    />
  );
}

function CommandSession({
  code,
  onOpenChange,
  initial = {},
  onSuccess,
  onRevisionConflictReload,
  onResult,
  inputSchema,
  title,
  requiresReason = false,
  presentation,
  contextKey,
  onSelectExistingClient,
  bookingBranchId,
  bookingClientSelectedId,
  onOperationLock,
  fixedVisitCancellation = false,
  fixedFields = {},
}: Props & { inputSchema: JsonSchema; title: string }) {
  const workspace = useWorkspace();
  const scope: IntentScope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code,
  };
  const [starting] = useState(() => {
    let intent: Intent | null = null,
      error = "";
    let foreignContext = false;
    try {
      if (typeof window !== "undefined") {
        const retained = readIntent(sessionStorage, scope);
        try {
          intent = commandIntentInContext(retained, contextKey);
        } catch (failure) {
          foreignContext = true;
          throw failure;
        }
        if (
          intent?.state === "unknown" &&
          Object.entries(fixedFields).some(
            ([key, value]) =>
              canonical(intent!.request[key]) !== canonical(value),
          )
        ) {
          foreignContext = true;
          throw new Error(
            "Сохранён запрос для другой записи. Откройте исходную форму для повтора.",
          );
        }
        intent = restoreCommandIntent(inputSchema, intent, {
          ...scope,
          branchId: workspace.branchId,
          allowedBranchIds: workspace.branches.map((branch) => branch.recordID),
          actions: workspace.schema.permissions.actions,
          initial,
        });
      }
    } catch (failure) {
      error = (failure as Error).message;
    }
    const request =
      intent?.request ??
      initialRequest(code, workspace.networkId, workspace.branchId, {
        ...initial,
      });
    const branch = workspace.branches.find(
      (item) => item.recordID === request.branchId,
    );
    return {
      intent,
      error,
      foreignContext,
      draft: requestToDraft(
        inputSchema,
        request,
        String(branch?.timezone ?? workspace.timeZone),
        code,
      ),
    };
  });
  const [draft, setDraft] = useState<Draft>(starting.draft),
    [intent, setIntent] = useState<Intent | null>(starting.intent);
  const [staffChangesNotSaved, setStaffChangesNotSaved] = useState(false);
  const [error, setError] = useState(starting.error),
    [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const formRef = useValidationFocus(fieldErrors);
  const inlineClientRef = useValidationFocus<HTMLDivElement>(fieldErrors);
  const [pending, setPending] = useState(false),
    busy = useRef(false),
    [review, setReview] = useState<Draft | null>(null);
  const [completed, setCompleted] = useState<{
    request: Draft;
    outcome: ActionOutcome;
  } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false),
    [abandon, setAbandon] = useState(false),
    [storageBroken, setStorageBroken] = useState(Boolean(starting.error) && !starting.foreignContext,
    );
  const [revisionError, setRevisionError] = useState(""),
    [revisionReload, reloadRevision] = useState(0),
    [conflict, setConflict] = useState(false);
  const bookingFormId = useId();
  const [existingClientSelected, setExistingClientSelected] = useState(false);
  const [clientSelectionPending, setClientSelectionPending] = useState(false);
  const selectingClientRef = useRef(false);
  const [clientOperationLocked, setClientOperationLocked] = useState(false);
  const clientOperationLockRef = useRef(false);
  const embeddedSelectionId = useRef<string | undefined>(undefined);
  const alive = useRef(true);
  const [bookingReadiness, setBookingReadiness] = useState<{draft: Draft; ready: boolean;
  } | null>(null);
  const bookingReadinessRef = useRef<{draft: Draft; ready: boolean} | null>(null,
  );
  const reportBookingReadiness = useCallback((ready: boolean) => {
    if (!alive.current) return;
    const next = {draft, ready};
    bookingReadinessRef.current = next;
    setBookingReadiness((previous) => previous?.draft === draft && previous.ready === ready ? previous : next,
      );
  }, [draft],
  );
  const target = revisionTarget[code],
    targetId = target ? String(draft[target[0]] ?? "") : "";
  const unknown = intent?.state === "unknown" || storageBroken;
  const staffRecoveryContext = {
    ...scope,
    branchId: workspace.branchId,
    employeeId: String(initial.employeeId ?? draft.employeeId ?? ""),
    mode: initial.mode ?? draft.mode,
    hasEmployee: Object.hasOwn(draft, "employee"),
    hasBranches: Object.hasOwn(draft, "branches"),
    actorId: workspace.schema.actor.id,
    actorNetworkId: workspace.schema.actor.networkId,
    contextKey,
  };
  const staffRecoveryIdentity = commandStatusJSON(staffRecoveryContext);
  const liveStaffRecovery = useRef<StaffRecoveryCurrent | null>(null);
  useLayoutEffect(() => {
    liveStaffRecovery.current = { context: staffRecoveryContext, intent };
    return () => { liveStaffRecovery.current = null; };
  }, [staffRecoveryIdentity, intent]);
  useEffect(() => {
    if (pending || storageBroken || !intent) return;
    const recovery = createStaffFailedIntentRecovery({
      intent,
      context: staffRecoveryContext,
      storage: sessionStorage,
      current: () => alive.current && !busy.current ? liveStaffRecovery.current : null,
      readStatus: (envelope, signal) => api("/v1/command-status/WF-29", {
        method: "POST",
        body: JSON.stringify(envelope),
        signal,
      }),
      onRecovered: () => {
        setIntent(null);
        setError("");
        setFieldErrors({});
        setReview(null);
        setAbandon(false);
        setStaffChangesNotSaved(true);
      },
    });
    void recovery?.run().catch(() => undefined);
    return () => recovery?.cancel();
  }, [intent, pending, storageBroken, staffRecoveryIdentity]);

  useLayoutEffect(() => {
    onOperationLock?.(pending || unknown || clientSelectionPending);
  }, [pending, unknown, clientSelectionPending, onOperationLock]);
  const categorySelection = useRef(
    initialIncomeCategorySelection(code, starting.draft),
  );
  const incomeCategoryPurpose = commandIncomeCategoryPurpose(code, draft);
  const incomeCategoryScope = commandIncomeCategoryScope(
    {
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      branchId: workspace.branchId,
      code,
      actor: workspace.schema.actor,
      permissions: workspace.schema.permissions,
      contextKey,
    },
    draft,
  );
  const canDefaultIncomeCategory =
    workspace.schema.actor.id === workspace.identity.userId &&
    workspace.schema.actor.networkId === workspace.networkId &&
    !pending &&
    !unknown &&
    !review &&
    !completed &&
    workspace.schema.permissions.readableModules?.includes(
      "finance_categories",
    ) === true;
  const incomeCategories = useSWR<IncomeCategorySnapshot>(
    canDefaultIncomeCategory && incomeCategoryPurpose
      ? [
          "command-income-category",
          incomeCategoryScope,
          workspace.networkId,
          incomeCategoryPurpose,
        ]
      : null,
    ([, scope, networkId, purpose]: [
      string,
      string,
      string,
      NonNullable<typeof incomeCategoryPurpose>,
    ]) => loadIncomeCategoryDefault(scope, networkId, purpose),
    { keepPreviousData: false },
  );
  useEffect(() => {
    const next = applyIncomeCategoryDefault(
      code,
      draft,
      categorySelection.current,
      { scope: incomeCategoryScope, networkId: workspace.networkId },
      incomeCategories.isValidating || incomeCategories.error
        ? undefined
        : incomeCategories.data,
      canDefaultIncomeCategory,
    );
    categorySelection.current = next.selection;
    if (next.draft !== draft) setDraft(next.draft);
  }, [
    code,
    draft,
    incomeCategoryScope,
    workspace.networkId,
    incomeCategories.data,
    incomeCategories.isValidating,
    incomeCategories.error,
    canDefaultIncomeCategory,
  ]);
  const sourceScope = JSON.stringify([
    scope.userId,
    scope.networkId,
    workspace.schema.actor,
    workspace.schema.permissions,
  ]);
  const unknownSource = useSWR(
    code === "WF-04" &&
      !draft.mode &&
      !unknown &&
      !pending &&
      !review &&
      !completed &&
      workspace.schema.modules.some((module) => module.handle === "channels") &&
      (!workspace.schema.permissions.readableModules ||
        workspace.schema.permissions.readableModules.includes("channels"))
      ? ["unknown-booking-source", sourceScope, scope.networkId]
      : null,
    ([, , networkId]: [string, string, string]) =>
      loadUnknownBookingSource(networkId),
    { keepPreviousData: false },
  );
  useEffect(() => {
    if (
      code !== "WF-04" ||
      draft.mode ||
      draft.sourceId ||
      draft.leadId ||
      unknown ||
      pending ||
      review ||
      completed ||
      unknownSource.isValidating ||
      !unknownSource.data
    )
      return;
    setDraft((current) =>
      current.sourceId || current.leadId
        ? current
        : { ...current, sourceId: unknownSource.data! },
    );
  }, [
    code,
    draft.mode,
    draft.sourceId,
    draft.leadId,
    unknown,
    pending,
    review,
    completed,
    sourceScope,
    unknownSource.data,
    unknownSource.isValidating,
  ]);
  const chosenBranch = workspace.branches.find(
    (branch) => branch.recordID === draft.branchId,
  );
  const timeZone = String(chosenBranch?.timezone ?? workspace.timeZone);
  const bookingClientScope = JSON.stringify([
    scope.userId,
    scope.networkId,
    draft.branchId,
    workspace.schema.actor,
    workspace.schema.permissions,
  ]);
  const [legacyClientContext] = useState(() => {
    if (code !== "WF-04" || typeof window === "undefined") return undefined;
    try {
      const retained = readIntent(sessionStorage, {
        ...scope,
        code: "WF-01",
      }) as (Intent & { contextKey?: string }) | null;
      const legacyKey = JSON.stringify([
        scope.userId,
        scope.networkId,
        draft.branchId,
        draft.employeeId,
        draft.startsAt,
        workspace.schema.actor,
        workspace.schema.permissions,
      ]);
      return retained?.contextKey === legacyKey
        ? { stableScope: bookingClientScope, legacyKey }
        : undefined;
    } catch {
      return undefined;
    }
  });
  const [clientCreation, setClientCreation] = useState<
    ReferenceCreateContext | undefined
  >();
  const autoClientScope = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      code !== "WF-04" ||
      draft.mode ||
      draft.clientId ||
      pending ||
      unknown ||
      !workspace.schema.permissions.actions.includes("WF-01") ||
      autoClientScope.current === bookingClientScope
    )
      return;
    autoClientScope.current = bookingClientScope;
    setClientCreation({
      scope: bookingClientScope,
      selectedValue: "",
      module: "clients",
      networkId: workspace.networkId,
      filters: {},
    });
  }, [
    code,
    draft.mode,
    draft.clientId,
    pending,
    unknown,
    bookingClientScope,
    workspace.networkId,
    workspace.schema.permissions.actions,
  ]);
  const liveBooking = useRef({
    scope: bookingClientScope,
    draft,
    editable: !pending && !unknown,
  });
  useLayoutEffect(() => {
    liveBooking.current = {
      scope: bookingClientScope,
      draft,
      editable: !pending && !unknown,
    };
  }, [bookingClientScope, draft, pending, unknown]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!targetId || !target || draft.expectedRevision !== undefined || unknown)
      return;
    let active = true;
    api<RecordData>(
      `/v1/records/${target[1]}/${targetId}?networkId=${workspace.networkId}`,
    )
      .then((record) => {
        if (active) {
          setDraft((current) => ({
            ...current,
            expectedRevision: record.revision,
          }));
          setRevisionError("");
        }
      })
      .catch((failure) => {
        if (active)
          setRevisionError(
            failure instanceof Error
              ? failure.message
              : "Не удалось прочитать версию записи",
          );
      });
    return () => {
      active = false;
    };
  }, [
    targetId,
    target,
    workspace.networkId,
    draft.expectedRevision,
    unknown,
    revisionReload,
  ]);
  useEffect(() => {
    if (
      code !== "WF-04" ||
      !draft.leadId ||
      draft.expectedLeadRevision !== undefined ||
      unknown
    )
      return;
    let active = true;
    const leadId = String(draft.leadId),
      clientId = draft.clientId,
      branchId = draft.branchId;
    api<RecordData>(
      `/v1/records/leads/${leadId}?networkId=${workspace.networkId}`,
    )
      .then((record) => {
        if (!active) return;
        if (
          record.client_id !== clientId ||
          record.network_id !== workspace.networkId ||
          record.recordID !== leadId ||
          record.module !== "leads" ||
          !Number.isSafeInteger(record.revision) ||
          record.revision < 1
        ) {
          setRevisionError("Не удалось подтвердить сделку клиента");
          return;
        }
        setDraft((current) =>
          current.leadId === leadId &&
          current.clientId === clientId &&
          current.branchId === branchId
            ? { ...current, expectedLeadRevision: record.revision }
            : current,
        );
        setRevisionError("");
      })
      .catch((failure) => {
        if (active)
          setRevisionError(
            failure instanceof Error
              ? failure.message
              : "Не удалось прочитать версию сделки",
          );
      });
    return () => {
      active = false;
    };
  }, [
    code,
    draft.leadId,
    draft.clientId,
    draft.branchId,
    draft.expectedLeadRevision,
    unknown,
    workspace.networkId,
    workspace.identity.userId,
    workspace.branchId,
    revisionReload,
  ]);
  const waitingRevision = Boolean(
    !unknown &&
    ((targetId && draft.expectedRevision === undefined) ||
      (code === "WF-04" &&
        draft.leadId &&
        draft.expectedLeadRevision === undefined)),
  );
  function edit(next: Draft) {
    if (pending || unknown || clientOperationLockRef.current) return;
    next = { ...next, ...fixedFields };
    if (fixedVisitCancellation) next = { ...next, visitId: initial.visitId, mode: "cancel" };
    next = bookingDraftChange(code, draft, next);
    if (code === "WF-08" && next.clientId !== draft.clientId) {
      delete next.leadId;
      delete next.sourceId;
    }
    if (
      code === "WF-08" &&
      next.branchId !== draft.branchId &&
      next.payment &&
      typeof next.payment === "object" &&
      !Array.isArray(next.payment)
    ) {
      next.payment = { ...(next.payment as Draft), cashAccountId: "" };
    }
    if (target && next[target[0]] !== draft[target[0]]) {
      delete next.expectedRevision;
      setRevisionError("");
    }
    if (
      code === "WF-01" &&
      next.clientId &&
      next.clientId !== draft.clientId &&
      Array.isArray(next.contacts) &&
      next.contacts.every(
        (contact) => !String((contact as Draft).value ?? "").trim(),
      )
    )
      delete next.contacts;
    categorySelection.current = incomeCategoryDraftEdit(
      code,
      draft,
      next,
      categorySelection.current,
    );
    setDraft(next);
    setReview(null);
    setAcknowledged(false);
    setFieldErrors({});
    setError("");
  }
  async function submit(request: Draft) {
    if (busy.current || storageBroken) return;
    if (
      Object.entries(fixedFields).some(
        ([key, value]) => canonical(request[key]) !== canonical(value),
      )
    ) {
      setError("Контекст операции изменился. Откройте исходную запись.");
      return;
    }
    const wasUnknown = intent?.state === "unknown";
    if (!wasUnknown && code === "WF-04" && !request.mode &&
      (bookingReadinessRef.current?.draft !== draft || !bookingReadinessRef.current.ready)) return;
    busy.current = true;
    setPending(true);
    setStaffChangesNotSaved(false);
    setError("");
    let operation: Intent | null = null;
    try {
      operation = withCommandIntentContext(
        prepareIntent(scope, request, intent),
        contextKey,
      );
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const outcome = await currentCommandOutcome(
        () =>
          executeAction(code, operation!.request, operation!.key, scope.userId),
        () => alive.current,
      );
      if (!outcome || !alive.current) return;
      if (outcome?.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил результат. Повторите сохранённый запрос.",
        );
      try {
        if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      } catch {
        if (alive.current)
          toast.warning(
            "Действие выполнено. Браузер сохранил старый запрос; его повтор вернёт этот же результат.",
          );
      }
      if (!alive.current) return;
      setIntent(null);
      setReview(null);
      toast.success("Действие выполнено");
      if (keepsResult(code))
        setCompleted({ request: operation.request, outcome });
      else {
        try {
          onResult?.(outcome);
          onSuccess?.();
        } catch {
          toast.info("Обновите список, чтобы увидеть результат");
        }
        onOpenChange(false);
      }
    } catch (failure) {
      if (!alive.current) return;
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось выполнить действие",
        );
      if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          if (!settleIntent(sessionStorage, operation, "rejected", true))
            return;
          if (alive.current) setIntent(rejected);
        } catch {
          if (alive.current)
            setError(
              "Сервер отклонил действие. Браузер не смог обновить сохранённый запрос; перед повтором проверьте данные.",
            );
        }
      }
      if (alive.current && failure instanceof ApiError) {
        if (typeof failure.details?.field === "string")
          setFieldErrors({ [failure.details.field]: failure.message });
        setConflict(
          ["REVISION_CONFLICT", "LEAD_REVISION_CONFLICT"].includes(
            failure.code ?? "",
          ),
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  function prepare() {
    if (starting.foreignContext) return;
    if (clientOperationLockRef.current || selectingClientRef.current) return;
    if (intent?.state === "unknown") {
      void submit(intent.request);
      return;
    }
    if (code === "WF-04" && !draft.mode &&
      (bookingReadinessRef.current?.draft !== draft || !bookingReadinessRef.current.ready)) return;
    const built = compactStatusCorrection
      ? buildVisitStatusCorrection(
          inputSchema,
          draft,
          initial,
          workspace.networkId,
        )
      : buildRequest(
          inputSchema,
          { ...draft, ...(code === "WF-04" && !draft.mode ? {sumDurations: true} : {}), networkId: workspace.networkId,
          },
          timeZone,
          code,
        );
    setFieldErrors(built.errors);
    if (Object.keys(built.errors).length) {
      setError("Проверьте отмеченные поля");
      return;
    }
    if (needsReview(code, built.request)) {
      setReview(built.request);
      setAcknowledged(false);
      return;
    }
    void submit(built.request);
  }
  function refreshRevision() {
    if (onRevisionConflictReload) {
      onRevisionConflictReload();
      return;
    }
    setConflict(false);
    setRevisionError("");
    setDraft((current) => {
      const next = { ...current };
      delete next.expectedRevision;
      if (code === "WF-04") delete next.expectedLeadRevision;
      return next;
    });
    reloadRevision((value) => value + 1);
    setReview(null);
  }
  function abandonIntent() {
    try {
      clearIntent(sessionStorage, scope);
      setIntent(null);
      setStorageBroken(false);
      setAbandon(false);
      setReview(null);
      setError("");
    } catch {
      setError("Браузер не смог удалить сохранённую операцию");
    }
  }
  if (starting.foreignContext) {
    const notice = (
      <Alert>
        <AlertTitle>Операция сохранена в другой форме</AlertTitle>
        <AlertDescription>
          <p>
            Вернитесь к исходной форме и филиалу, чтобы проверить результат или
            повторить сохранённый запрос.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Закрыть
          </Button>
        </AlertDescription>
      </Alert>
    );
    return presentation === "inline-client" ? (
      notice
    ) : (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Сохранённое создание клиента</DialogTitle>
          </DialogHeader>
          {notice}
        </DialogContent>
      </Dialog>
    );
  }
  if (completed) {
    const close = () => {
      try {
        onResult?.(completed.outcome);
        onSuccess?.();
      } catch {
        toast.info("Обновите список, чтобы увидеть результат");
      }
      onOpenChange(false);
    };
    return (
      <Sheet open onOpenChange={close}>
        <FormSheetContent className="overflow-y-auto overscroll-contain px-6 pb-6">
          <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
            <SheetTitle>{title}</SheetTitle>
            <SheetDescription>
              Подтверждённый результат сервера
            </SheetDescription>
          </SheetHeader>
          <CommandResult
            code={code}
            request={completed.request}
            outcome={completed.outcome}
            onContinue={(request) => {
              const next = requestToDraft(inputSchema, request, timeZone, code);
              categorySelection.current = initialIncomeCategorySelection(
                code,
                next,
              );
              setDraft(next);
              setCompleted(null);
              setAcknowledged(false);
              setError("");
              setFieldErrors({});
            }}
          />
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button type="button" onClick={close}>
              Закрыть результат
            </Button>
          </SheetFooter>
        </FormSheetContent>
      </Sheet>
    );
  }
  const compactStatusCorrection =
    code === "WF-05" &&
    initial.mode === "edit" &&
    initial.patch &&
    typeof initial.patch === "object" &&
    !Array.isArray(initial.patch) &&
    Object.keys(initial.patch).length === 1 &&
    typeof (initial.patch as Record<string, unknown>).stateId === "string" &&
    /^[1-9]\d*$/.test(
      String((initial.patch as Record<string, unknown>).stateId),
    );
  if (
    (code === "WF-06" && initial.stateId && initial.actionCode) ||
    compactStatusCorrection ||
    (fixedVisitCancellation && code === "WF-05" && initial.mode === "cancel" && initial.visitId && initial.stateId && initial.actionCode)
  ) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next && !pending) onOpenChange(false);
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          aria-describedby={undefined}
          showCloseButton={!pending}
        >
          <form
            ref={formRef}
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending && !waitingRevision && !storageBroken && !conflict)
                prepare();
            }}
          >
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            {error ? (
              <ErrorState title={fixedVisitCancellation ? "Запись не отменена" : "Статус не изменён"} error={error} />
            ) : null}
            {revisionError ? (
              <ErrorState
                title="Не удалось прочитать запись"
                error={revisionError}
              />
            ) : null}
            {unknown && !pending ? (
              <Alert>
                <AlertTitle>Результат запроса неизвестен</AlertTitle>
                <AlertDescription>
                  Повтор отправит то же действие с прежним ключом.
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setAbandon(true)}
                  >
                    Отказаться от сохранённого запроса…
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            {abandon ? (
              <Alert variant="destructive">
                <AlertTitle>Сначала проверьте статус записи</AlertTitle>
                <AlertDescription>
                  Предыдущее действие могло выполниться.
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={abandonIntent}
                  >
                    Проверил результат — забыть запрос
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setAbandon(false)}
                  >
                    Сохранить возможность повтора
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            {conflict ? (
              <Button type="button" variant="outline" onClick={fixedVisitCancellation ? () => { onSuccess?.(); onOpenChange(false); } : refreshRevision}>
                Обновить запись
              </Button>
            ) : null}
            {requiresReason || compactStatusCorrection ? (
              <Field>
                <FieldLabel htmlFor="visit-transition-reason">
                  Причина
                </FieldLabel>
                <Textarea
                  id="visit-transition-reason"
                  value={String(draft.reason ?? "")}
                  onChange={(event) =>
                    edit({ ...draft, reason: event.target.value })
                  }
                  disabled={pending || unknown}
                  required
                />
              </Field>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                Отмена
              </Button>
              <Button
                type="submit"
                disabled={
                  pending || waitingRevision || storageBroken || conflict
                }
              >
                {pending
                  ? "Сохраняем…"
                  : unknown
                    ? "Повторить запрос"
                    : fixedVisitCancellation ? "Отменить запись" : "Изменить статус"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    );
  }
  if (review && ["WF-08", "WF-09"].includes(code)) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next && !pending) setReview(null);
        }}
      >
        <DialogContent
          className="max-h-[90dvh] overflow-y-auto sm:max-w-md"
          aria-describedby={undefined}
          showCloseButton={!pending}
          onEscapeKeyDown={(event) => {
            if (pending) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (pending) event.preventDefault();
          }}
        >
          <form
            ref={formRef}
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending && !storageBroken && !conflict && acknowledged)
                void submit(review);
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {code === "WF-08"
                  ? "Подтвердить продажу"
                  : "Подтвердить оплату"}
              </DialogTitle>
            </DialogHeader>
            {error ? (
              <ErrorState title="Действие не завершено" error={error} />
            ) : null}
            {unknown && !pending ? (
              <Alert>
                <AlertTitle>Результат запроса неизвестен</AlertTitle>
                <AlertDescription>
                  Повтор отправит тот же запрос с прежним ключом.
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setAbandon(true)}
                  >
                    Отказаться от сохранённого запроса…
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            {abandon ? (
              <Alert variant="destructive">
                <AlertTitle>Сначала проверьте журнал операций</AlertTitle>
                <AlertDescription>
                  Предыдущее действие могло выполниться. Новое действие может
                  создать дубль.
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={abandonIntent}
                  >
                    Проверил результат — забыть сохранённый запрос
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setAbandon(false)}
                  >
                    Сохранить возможность повтора
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            <CompactCommandReview
              request={review}
              schema={inputSchema}
              code={code}
              timeZone={timeZone}
            />
            <Field orientation="horizontal">
              <Checkbox
                id="command-confirmation"
                checked={acknowledged}
                onCheckedChange={(value) => setAcknowledged(value === true)}
                disabled={pending}
              />
              <FieldLabel htmlFor="command-confirmation">
                Подтверждаю действие
              </FieldLabel>
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setReview(null)}
              >
                Назад
              </Button>
              <Button
                type="submit"
                disabled={pending || storageBroken || conflict || !acknowledged}
              >
                {pending ? (
                  <LoaderCircle
                    className="animate-spin"
                    data-icon="inline-start"
                  />
                ) : null}
                {pending
                  ? "Выполняем…"
                  : unknown
                    ? "Повторить запрос"
                    : "Подтвердить"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    );
  }
  const bookingNotices = (
    <>
      {error ? (
        <ErrorState title="Действие не завершено" error={error} />
      ) : null}
      {Object.keys(fieldErrors).length ? (
        <ul
          role="alert"
          className="flex list-disc flex-col gap-1 pl-5 text-sm text-destructive"
        >
          {describeErrors(fieldErrors).map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      ) : null}
      {unknown && !pending ? (
        <Alert>
          <AlertTitle>Результат сохранённого запроса неизвестен</AlertTitle>
          <AlertDescription>
            <p>
              Форма заблокирована. Повтор отправит тот же запрос с прежним
              ключом.
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setAbandon(true)}
            >
              Отказаться от сохранённого запроса…
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {abandon ? (
        <Alert variant="destructive">
          <AlertTitle>Сначала проверьте результат</AlertTitle>
          <AlertDescription>
            <p>
              Предыдущее действие могло выполниться. Отказ не отменяет операцию
              на сервере.
            </p>
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              onClick={abandonIntent}
            >
              Проверил результат — забыть запрос
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setAbandon(false)}
            >
              Сохранить возможность повтора
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {revisionError ? (
        <ErrorState
          title="Запись недоступна"
          error={revisionError}
          onRetry={() => reloadRevision((value) => value + 1)}
        />
      ) : null}
      {conflict ? (
        <Alert>
          <AlertTitle>Запись изменена другим сотрудником</AlertTitle>
          <AlertDescription>
            <Button type="button" variant="outline" onClick={refreshRevision}>
              Прочитать текущую версию
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
  if (
    code === "WF-01" &&
    !draft.clientId &&
    presentation === "inline-client" &&
    onSelectExistingClient
  ) {
    return (
      <div
        ref={inlineClientRef}
        className="flex min-w-0 flex-col gap-4"
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
            if (
              !pending &&
              !waitingRevision &&
              !storageBroken &&
              !conflict &&
              !existingClientSelected &&
              !clientSelectionPending
            )
              prepare();
          }
        }}
      >
        {bookingNotices}
        <BookingClientFields
          value={draft}
          onChange={edit}
          onSelectExistingClient={(record) => {
            setExistingClientSelected(Boolean(record));
            if (record) {
              setClientSelectionPending(false);
              onOperationLock?.(false);
            }
            onSelectExistingClient(record);
            if (record) onOpenChange(false);
          }}
          selectedClientId={bookingClientSelectedId}
          branchId={bookingBranchId}
          contextKey={contextKey}
          disabled={pending || unknown}
          errors={fieldErrors}
          onSelectionPending={setClientSelectionPending}
        />
        <Button
          type="button"
          disabled={
            pending ||
            waitingRevision ||
            storageBroken ||
            conflict ||
            existingClientSelected ||
            clientSelectionPending
          }
          onClick={() => {
            if (
              !pending &&
              !waitingRevision &&
              !storageBroken &&
              !conflict &&
              !existingClientSelected &&
              !selectingClientRef.current
            )
              prepare();
          }}
        >
          {pending
            ? "Создаём…"
            : unknown
              ? "Повторить сохранённый запрос"
              : "Создать клиента"}
        </Button>
      </div>
    );
  }
  if (code === "WF-01" && !draft.clientId) {
    return (
      <Dialog open onOpenChange={(next)=>{if(!pending&&!unknown)onOpenChange(next);}}>
      <DialogContent scrollMode="custom" aria-describedby={undefined} showCloseButton={!pending&&!unknown}
        className="flex h-[min(900px,94dvh)] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1400px]"
        onEscapeKeyDown={(event)=>{if(pending||unknown)event.preventDefault();}}
        onInteractOutside={(event)=>{if(pending||unknown)event.preventDefault();}}>
        <DialogHeader className="px-6 py-4 pr-14"><DialogTitle>Новый клиент</DialogTitle></DialogHeader>
        <form ref={formRef} className="flex min-h-0 flex-1 flex-col gap-4 px-4 pb-4 sm:px-6" onSubmit={(event)=>{event.preventDefault();if(!pending&&!waitingRevision&&!storageBroken&&!conflict&&!existingClientSelected&&!selectingClientRef.current)prepare();}}>
          {bookingNotices}
          {presentation === "inline-client" && onSelectExistingClient ? (
              <ReferencePicker module="clients" label="Найти существующего клиента" allowCreate={false} filters={{"filter.active":"true"}} value={String(bookingClientSelectedId??"")} disabled={pending||unknown} onChange={async(id)=>{
            if(pending||unknown||selectingClientRef.current)return;
            selectingClientRef.current=true;setClientSelectionPending(true);
            try{const record=id?await api<RecordData>(`/v1/records/clients/${encodeURIComponent(id)}?networkId=${encodeURIComponent(workspace.networkId)}`,
                        ):undefined;
              if(!alive.current)return;
              if(record&&(record.module!=="clients"||record.recordID!==id||record.network_id!==workspace.networkId||record.active!==true||record.merged_into_id))throw new Error("Не удалось проверить выбранного клиента",
                      );
              selectingClientRef.current=false;setClientSelectionPending(false);onOperationLock?.(false);
              setExistingClientSelected(Boolean(record));onSelectExistingClient(record);if(record)onOpenChange(false);
            }catch(failure){if(alive.current)setError((failure as Error).message);}finally{selectingClientRef.current=false;if(alive.current)setClientSelectionPending(false);}
          }}/>
            ) : null}
          <SchemaFields schema={inputSchema} value={draft} onChange={edit} layout="client" environment={{code,root:draft,branchId:bookingBranchId??workspace.branchId,timeZone,errors:fieldErrors,disabled:pending||unknown,Reference:ReferencePicker,
              }} />
          <DialogFooter className="-mx-4 -mb-4 border-t px-4 py-4 sm:-mx-6 sm:px-6">
            <Button type="button" variant="outline" disabled={pending||unknown||clientSelectionPending} onClick={()=>onOpenChange(false)}>Закрыть</Button>
            <Button type="submit" disabled={pending||waitingRevision||storageBroken||conflict||existingClientSelected||clientSelectionPending}>{pending? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" data-icon="inline-start"/>
                ) :null}{pending?"Создаём…":unknown?"Повторить сохранённый запрос":"Создать клиента"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    );
  }
  if (code === "WF-04" && !draft.mode) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!pending && !clientOperationLockRef.current) onOpenChange(next);
        }}
      >
        <DialogContent
          scrollMode="custom"
          className="flex h-[94dvh] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1480px]"
          aria-describedby={undefined}
          showCloseButton={!pending && !clientOperationLocked}
          onEscapeKeyDown={(event) => {
            if (pending || clientOperationLockRef.current)
              event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (pending || clientOperationLockRef.current)
              event.preventDefault();
          }}
        >
          <DialogHeader className="px-6 py-4 pr-14">
            <DialogTitle>Новая запись</DialogTitle>
          </DialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain bg-muted/30 px-4 pb-4 sm:px-6">
            {bookingNotices}
            <div className="grid flex-1 items-start gap-4 lg:items-stretch lg:grid-cols-[minmax(220px,0.72fr)_minmax(0,1.7fr)_minmax(280px,1fr)]">
              <form
                id={bookingFormId}
                ref={formRef}
                className="contents"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (
                    !pending &&
                    !waitingRevision &&
                    !storageBroken &&
                    !conflict
                  )
                    prepare();
                }}
              >
                <SchemaFields
                  schema={inputSchema}
                  value={draft}
                  onChange={edit}
                  layout="booking"
                  onBookingReady={reportBookingReadiness}
                  bookingClientDetailsVisible={clientCreation?.scope !== bookingClientScope || unknown}
                  environment={{
                    code,
                    root: draft,
                    actorEmployeeId: workspace.schema.actor.employeeId,
                    branchId: workspace.branchId,
                    timeZone,
                    errors: fieldErrors,
                    disabled: pending || unknown || clientOperationLocked,
                    Reference: ReferencePicker,
                  }}
                  bookingClientEditor={clientCreation?.scope === bookingClientScope && !unknown ? (
                <>
                  <CommandDialog
                    code="WF-01"
                    open
                    initial={{ contacts: [] }}
                    presentation="inline-client"
                    onOperationLock={(locked) => {
                      if (
                        !alive.current ||
                        liveBooking.current.scope !== clientCreation.scope
                      )
                        return;
                      clientOperationLockRef.current = locked;
                      setClientOperationLocked(locked);
                    }}
                    bookingBranchId={String(draft.branchId ?? "")}
                    bookingClientSelectedId={String(draft.clientId ?? "")}
                    onSelectExistingClient={(record) => {
                      const live = liveBooking.current;
                      if (
                        !alive.current ||
                        !live.editable ||
                        live.scope !== clientCreation.scope
                      )
                        return;
                      if (
                        record &&
                        (record.module !== "clients" ||
                          record.network_id !== workspace.networkId)
                      )
                        return;
                      const next = { ...live.draft };
                      if (record) {
                        next.clientId = record.recordID;
                        embeddedSelectionId.current = record.recordID;
                      } else {
                        if (
                          next.clientId !== embeddedSelectionId.current &&
                          next.clientId !== String(draft.clientId ?? "")
                        )
                          return;
                        delete next.clientId;
                        embeddedSelectionId.current = undefined;
                      }
                      setDraft(bookingDraftChange(code, live.draft, next),
                            );
                    }}
                    contextKey={legacyClientContext?.stableScope === clientCreation.scope ? legacyClientContext.legacyKey : clientCreation.scope}
                    onOpenChange={(next) => {
                      if (
                        !next &&
                        alive.current &&
                        !clientOperationLockRef.current &&
                        liveBooking.current.scope === clientCreation.scope
                      )
                        setClientCreation(undefined);
                    }}
                    onResult={(outcome) => {
                      const live = liveBooking.current;
                      if (
                        !alive.current ||
                        !live.editable ||
                        live.scope !== clientCreation.scope
                      )
                        return;
                      const client = createdReferenceRecord(
                        clientFromOutcome(outcome),
                        clientCreation,
                        {
                          scope: live.scope,
                          selectedValue: String(live.draft.clientId ?? "",
                                ),
                        },
                      );
                      if (client) {
                        // An accepted child result may update its own locked booking.
                        const next = bookingDraftChange(code, live.draft, {
                          ...live.draft,
                          clientId: client.recordID,
                        },
                              );
                        setDraft(next);
                        setFieldErrors({});
                        setError("");
                      } else {
                        setError(
                          "Не удалось привязать созданного клиента. Проверьте клиента в списке перед новым созданием.",
                        );
                      }
                      // Release synchronously: the child closes before its pending effect runs.
                      clientOperationLockRef.current = false;
                      setClientOperationLocked(false);
                    }}
                  />
                </>
              ) : null}
                  bookingClientActions={
                    Boolean(draft.clientId) && clientCreation?.scope !== bookingClientScope ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={pending || unknown || clientOperationLocked}
                        onClick={() => {
                          const next = { ...draft };
                          delete next.clientId;
                          edit(next);
                          if (!workspace.schema.permissions.actions.includes("WF-01",
                            )) return;
                          setClientCreation({
                            scope: bookingClientScope,
                            selectedValue: "",
                            module: "clients",
                            networkId: workspace.networkId,
                            filters: {},
                          });
                        }}
                      >
                        ‹ Сменить клиента
                      </Button>
                    ) : null
                  }
                />
              </form>

            </div>
          </div>
          <DialogFooter className="mx-0 mb-0 border-t px-6 py-4">
            <Button
              type="button"
              variant="outline"
              disabled={pending || clientOperationLocked}
              onClick={() => onOpenChange(false)}
            >
              Закрыть
            </Button>
            <Button
              type="submit"
              form={bookingFormId}
              disabled={
                pending ||
                waitingRevision ||
                storageBroken ||
                conflict ||
                clientOperationLocked ||
                (!unknown && (bookingReadiness?.draft !== draft || !bookingReadiness.ready))
              }
            >
              {pending ? (
                <LoaderCircle
                  className="animate-spin"
                  aria-hidden="true"
                  data-icon="inline-start"
                />
              ) : null}
              {pending
                ? "Создаём…"
                : unknown
                  ? "Повторить сохранённый запрос"
                  : "Создать запись"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <FormSheetContent
        className="overflow-y-auto overscroll-contain px-6 pb-6"
        showCloseButton={!pending}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <form
          ref={formRef}
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !pending &&
              !waitingRevision &&
              !storageBroken &&
              !conflict &&
              (!review || acknowledged)
            ) {
              if (review) void submit(review);
              else prepare();
            }
          }}
        >
          <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
            <SheetTitle>{review ? "Проверьте действие" : title}</SheetTitle>
            {review ? (
              <SheetDescription>
                Проверьте данные перед выполнением. Проведённые факты изменяются
                через отдельное исправление или возврат.
              </SheetDescription>
            ) : null}
          </SheetHeader>
          {staffChangesNotSaved ? (
            <StaffFailedIntentNotice />
          ) : error ? (
            <ErrorState title="Действие не завершено" error={error} />
          ) : null}
          {Object.keys(fieldErrors).length ? (
            <ul
              role="alert"
              className="flex list-disc flex-col gap-1 pl-5 text-sm text-destructive"
            >
              {describeErrors(fieldErrors).map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          ) : null}
          {unknown && !pending ? (
            <Alert>
              <AlertTitle>Результат сохранённого запроса неизвестен</AlertTitle>
              <AlertDescription>
                <p>
                  Форма заблокирована. Повтор отправит тот же запрос с прежним
                  ключом и позволит получить его результат без повторного
                  проведения.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => setAbandon(true)}
                >
                  Отказаться от сохранённого запроса…
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {abandon ? (
            <Alert variant="destructive">
              <AlertTitle>Сначала проверьте журнал операций</AlertTitle>
              <AlertDescription>
                <p>
                  Предыдущее действие могло выполниться. Новое действие после
                  отказа может создать дубль. Отказ не отменяет операцию на
                  сервере.
                </p>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={abandonIntent}
                >
                  Проверил результат — забыть сохранённый запрос
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAbandon(false)}
                >
                  Сохранить возможность повтора
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {revisionError ? (
            <ErrorState
              title="Запись недоступна"
              error={revisionError}
              onRetry={() => reloadRevision((value) => value + 1)}
            />
          ) : null}
          {conflict ? (
            <Alert>
              <AlertTitle>Запись изменена другим сотрудником</AlertTitle>
              <AlertDescription>
                <p>
                  {onRevisionConflictReload
                    ? "Обновите список и откройте запись заново."
                    : "Сначала перечитайте текущую версию. Введённые значения сохранятся для проверки."}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={refreshRevision}
                >
                  {onRevisionConflictReload ? "Обновить список" : "Прочитать текущую версию"}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {review ? (
            <FieldGroup>
              <CommandSummary
                request={review}
                schema={inputSchema}
                code={code}
                timeZone={timeZone}
              />
              <Field orientation="horizontal">
                <Checkbox
                  id="command-confirmation"
                  checked={acknowledged}
                  onCheckedChange={(value) => setAcknowledged(value === true)}
                  disabled={pending}
                />
                <FieldLabel htmlFor="command-confirmation">
                  Данные проверены, подтверждаю выполнение
                </FieldLabel>
              </Field>
            </FieldGroup>
          ) : (
            <>
              {Object.keys(fixedFields).length ? (
                <div className="rounded-lg border p-3 text-sm space-y-1">
                  {fixedFields.employeeId ? (
                    <p>
                      Сотрудник:{" "}
                      <ReferenceLabel
                        module="employees"
                        value={fixedFields.employeeId}
                      />
                    </p>
                  ) : null}
                  {fixedFields.branchId ? (
                    <p>
                      Филиал:{" "}
                      <ReferenceLabel
                        module="branches"
                        value={fixedFields.branchId}
                      />
                    </p>
                  ) : null}
                  {fixedFields.workDate ? (
                    <p>Дата: {String(fixedFields.workDate)}</p>
                  ) : null}
                  {fixedFields.periodId ? (
                    <p>Период: {String(fixedFields.periodId)}</p>
                  ) : null}
                  {fixedFields.runId ? (
                    <p>Расчёт: {String(fixedFields.runId)}</p>
                  ) : null}
                </div>
              ) : null}
              <SchemaFields
              className={formFieldGrid}
              schema={Object.keys(fixedFields).length ? {
                  ...effectiveSchema(inputSchema, draft),
                  oneOf: undefined,
                  anyOf: undefined,
                  allOf: undefined,
                  properties: Object.fromEntries(
                    Object.entries(
                      effectiveSchema(inputSchema, draft).properties ?? {},
                    ).filter(([key]) => !(key in fixedFields)),
                  ),
                } : inputSchema}
              value={draft}
              onChange={edit}
              layout="primary"
              environment={{
                code,
                root: draft,
                actorEmployeeId: workspace.schema.actor.employeeId,
                branchId: workspace.branchId,
                timeZone,
                errors: fieldErrors,
                disabled: pending || unknown,
                Reference: ReferencePicker,
              }}
              />
            </>
          )}
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => (review ? setReview(null) : onOpenChange(false))}
            >
              {review ? "Назад к форме" : "Закрыть"}
            </Button>
            <Button
              type="submit"
              disabled={
                pending ||
                waitingRevision ||
                storageBroken ||
                (review !== null && !acknowledged) ||
                conflict
              }
            >
              {pending ? (
                <LoaderCircle
                  className="animate-spin"
                  data-icon="inline-start"
                />
              ) : null}
              {pending
                ? "Выполняем…"
                : unknown
                  ? "Повторить сохранённый запрос"
                  : review
                    ? "Подтвердить и выполнить"
                    : needsReview(code, draft)
                      ? "Проверить действие"
                      : "Выполнить"}
            </Button>
          </SheetFooter>
        </form>
      </FormSheetContent>
    </Sheet>
  );
}
function CompactCommandReview({
  request,
  schema,
  code,
  timeZone,
}: {
  request: Draft;
  schema: JsonSchema;
  code: string;
  timeZone: string;
}) {
  const payment = request.payment as Draft | undefined;
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">Клиент</dt>
        <dd className="min-w-0 break-words">
          <ReferenceLabel module="clients" value={request.clientId} />
        </dd>
        {code === "WF-08" ? (
          <>
            <dt className="text-muted-foreground">Филиал</dt>
            <dd className="min-w-0 break-words">
              <ReferenceLabel module="branches" value={request.branchId} />
            </dd>
            <dt className="text-muted-foreground">Позиции</dt>
            <dd>{Array.isArray(request.items) ? request.items.length : 0}</dd>
            {payment?.amountMinor !== undefined ? (
              <>
                <dt className="text-muted-foreground">Оплата</dt>
                <dd>{money(payment.amountMinor)}</dd>
              </>
            ) : null}
            {Array.isArray(request.installments) ? (
              <>
                <dt className="text-muted-foreground">Платежи по графику</dt>
                <dd>{request.installments.length}</dd>
              </>
            ) : null}
          </>
        ) : (
          <>
            <dt className="text-muted-foreground">Сумма</dt>
            <dd>{money(request.amountMinor)}</dd>
            <dt className="text-muted-foreground">Касса или счёт</dt>
            <dd className="min-w-0 break-words">
              <ReferenceLabel
                module="cash_accounts"
                value={request.cashAccountId}
              />
            </dd>
          </>
        )}
      </dl>
      <details className="rounded-lg border p-3">
        <summary className="cursor-pointer text-sm">
          Все данные операции
        </summary>
        <div className="mt-3 max-h-48 overflow-y-auto border-t pt-3">
          <CommandSummary
            request={request}
            schema={schema}
            code={code}
            timeZone={timeZone}
          />
        </div>
      </details>
    </div>
  );
}
