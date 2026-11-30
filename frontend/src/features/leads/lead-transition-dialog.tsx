"use client";

import { DateTimePicker } from "@/components/shared/date-time-picker";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { api, executeAction, fetcher } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { useLeadStageOptions } from "./lead-stage-options";
import {
  clearIntent,
  prepareIntent,
  persistIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import {
  validStoredRequest,
  localToInstant,
} from "@/features/commands/schema-model";
import {
  ReferenceLabel,
  ReferencePicker,
} from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import {
  Sheet,
  SheetHeader,
  SheetTitle,
  SheetFooter,
} from "@/components/ui/sheet";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  conditionInputMatches,
  conditionNeedsInput,
  conditionValueText,
  isBlankTransitionValue,
  type TransitionCondition,
} from "./lead-transition-conditions";

type Props = {
  initial: Record<string, unknown>;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
};
type Condition = TransitionCondition;
const inputs: Record<string, string> = {
  refusal_reason_id: "declineReasonId",
  note: "note",
  next_contact_at: "nextContactAt",
  reason: "reason",
};
const labels: Record<string, string> = {
  refusal_reason_id: "Причина отказа",
  note: "Комментарий",
  next_contact_at: "Следующий контакт",
  reason: "Причина действия",
};

function transitionDisplayName(
  rule: RecordData | undefined,
  target: RecordData | undefined,
  stateId: unknown,
) {
  const name = typeof rule?.name === "string" ? rule.name.trim() : "";
  if (name) return name;
  const targetName =
    typeof target?.name === "string" && target.name.trim()
      ? target.name.trim()
      : typeof target?.code === "string" && target.code.trim()
        ? target.code.trim()
        : String(stateId ?? "выбранный этап");
  return `Перевести в «${targetName}»`;
}

export function LeadTransitionDialog(props: Props) {
  const workspace = useWorkspace();
  return (
    <TransitionSession
      key={JSON.stringify([
        workspace.identity.userId,
        workspace.networkId,
        workspace.branchId,
        props.initial.leadId,
        props.initial.stateId,
        props.initial.actionCode,
      ])}
      {...props}
    />
  );
}

function TransitionSession({ initial, onOpenChange, onSuccess }: Props) {
  const workspace = useWorkspace();
  const workflow = workspace.schema.workflows.find(
    (item) => item.code === "WF-03",
  );
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: "WF-03",
  };
  const [saved] = useState(() => {
    try {
      return {
        intent: readIntent(sessionStorage, scope, (storedRequest) =>
          workflow
            ? validStoredRequest(workflow.inputSchema, storedRequest)
            : false,
        ),
        error: "",
      };
    } catch (error) {
      return { intent: null, error: (error as Error).message };
    }
  });
  const [intent, setIntent] = useState<Intent | null>(saved.intent);
  const [request, setRequest] = useState<Record<string, unknown>>(() =>
    saved.intent?.state === "unknown"
      ? saved.intent.request
      : { ...initial, networkId: workspace.networkId },
  );
  const [error, setError] = useState(saved.error);
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [localContact, setLocalContact] = useState("");
  const [invalid, setInvalid] = useState<string[]>([]);
  const alive = useRef(true),
    busy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const unknown = intent?.state === "unknown" && !pending;
  const differentLead = String(request.leadId) !== String(initial.leadId);
  const changedContext =
    unknown &&
    (differentLead ||
      String(request.stateId) !== String(initial.stateId) ||
      String(request.actionCode ?? "") !== String(initial.actionCode ?? ""));
  const lead = useSWR<RecordData>(
    changedContext
      ? null
      : ([
          `/v1/records/leads/${request.leadId}?networkId=${workspace.networkId}`,
          workspace.identity.userId,
          workspace.branchId,
          initial.expectedRevision ?? null,
        ] as const),
    ([path]) => fetcher(path),
  );
  const target = useSWR<RecordData>(
    changedContext
      ? null
      : `/v1/records/lifecycle_states/${request.stateId}?networkId=${workspace.networkId}`,
    fetcher,
  );
  const transitions = useLeadStageOptions();
  const rule = (
    transitions.data?.bySource?.[String(lead.data?.stage_id)] ?? []
  ).find(
    (row) =>
      String(row.to_state_id) === String(request.stateId) &&
      (!request.actionCode || row.action_code === request.actionCode),
  );
  let rawConditions = rule?.conditions_json;
  if (typeof rawConditions === "string") {
    try {
      rawConditions = JSON.parse(rawConditions);
    } catch {
      rawConditions = undefined;
    }
  }
  const conditions: Condition[] = Array.isArray(rawConditions)
    ? (rawConditions as Condition[])
    : [];
  const requiredConditions = conditions.filter(
    (condition) => condition.op === "required" || condition.op === "equals",
  );
  const missing = requiredConditions.filter((condition) =>
    conditionNeedsInput(condition, lead.data?.[condition.field]),
  );
  const fields = [...new Set(missing.map((condition) => condition.field))];
  const unsupportedFields = fields.filter((field) => !inputs[field]);
  const unsupported = unsupportedFields.length > 0;
  const leadFields = workspace.schema.modules.find(
    (module) => module.handle === "leads",
  )?.fields;
  const unsupportedLabels = unsupportedFields.flatMap((name) => {
    const label = leadFields?.find((field) => field.name === name)?.label;
    return label ? [`«${label}»`] : [];
  });
  const loading = !lead.data || !target.data || !transitions.data;
  const readError = lead.error || target.error || transitions.error;
  const title = transitionDisplayName(rule, target.data, request.stateId);
  const zone = String(
    workspace.branches.find(
      (branch) => branch.recordID === lead.data?.branch_id,
    )?.timezone ?? workspace.timeZone,
  );
  async function send() {
    if (busy.current || saved.error || changedContext) return;
    let nextContactAt: string | undefined;
    try {
      if (localContact) nextContactAt = localToInstant(localContact, zone);
    } catch (failure) {
      setError((failure as Error).message);
      return;
    }
    const currentRequest: Record<string, unknown> = {
      ...request,
      ...(nextContactAt ? { nextContactAt } : {}),
    };
    const absent = unknown
      ? []
      : fields.filter((field) =>
          isBlankTransitionValue(currentRequest[inputs[field]]),
        );
    setInvalid(absent);
    if (absent.length) {
      setError(`Заполните: ${absent.map((field) => labels[field]).join(", ")}`);
      return;
    }
    const mismatched = unknown
      ? []
      : missing.filter(
          (condition) =>
            condition.op === "equals" &&
            !conditionInputMatches(
              condition,
              currentRequest[inputs[condition.field]],
            ),
        );
    if (mismatched.length) {
      setInvalid([...new Set(mismatched.map((condition) => condition.field))]);
      setError(
        `Укажите настроенное значение: ${mismatched
          .map((condition) =>
            condition.field === "refusal_reason_id"
              ? "причину отказа, указанную над полем"
              : conditionValueText(condition.value),
          )
          .join(", ")}`,
      );
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | null = null;
    try {
      const payload =
        unknown && intent
          ? intent.request
          : {
              ...currentRequest,
              expectedRevision: request.expectedRevision ?? lead.data?.revision,
            };
      operation = prepareIntent(scope, payload, intent);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const result = await executeAction(
        "WF-03",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (result.ok !== true) throw new Error("Сервер не подтвердил переход");
      if (!alive.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      if (!alive.current) return;
      setIntent(null);
      onSuccess?.();
      onOpenChange(false);
    } catch (failure) {
      if (!alive.current) return;
      if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
        const rejected = { ...operation, state: "rejected" as const };
        if (!settleIntent(sessionStorage, operation, "rejected", true)) return;
        if (alive.current) setIntent(rejected);
      }
      if (alive.current) {
        setError((failure as Error).message);
        setConflict(
          (failure as { code?: string }).code === "REVISION_CONFLICT",
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  async function refresh() {
    try {
      const fresh = await api<RecordData>(
        `/v1/records/leads/${request.leadId}?networkId=${workspace.networkId}`,
      );
      if (!alive.current) return;
      await lead.mutate(fresh, { revalidate: false });
      setRequest((current) => ({
        ...current,
        expectedRevision: fresh.revision,
      }));
      setConflict(false);
      setError("");
    } catch (failure) {
      if (alive.current) setError((failure as Error).message);
    }
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!pending) onOpenChange(open);
      }}
    >
      <FormSheetContent
        className="overflow-y-auto overscroll-contain"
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
          className="flex min-h-0 flex-1 flex-col gap-4 px-6 pb-6"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
            <SheetTitle>
              {changedContext
                ? "Незавершённый переход"
                : unknown
                  ? "Повторить переход"
                  : title}
            </SheetTitle>
          </SheetHeader>
          {readError ? (
            <ErrorState error={readError?.message ?? String(readError)} />
          ) : loading && !unknown ? (
            <LoadingState />
          ) : null}
          {error ? <ErrorState error={error} /> : null}
          {unknown ? (
            <Alert>
              <AlertDescription>
                {changedContext
                  ? differentLead
                    ? `Сохранён переход другой сделки №${request.leadId}. Откройте исходную сделку для повтора.`
                    : "Сохранён другой переход этой сделки. Откройте исходный переход для повтора."
                  : "Результат предыдущего запроса неизвестен. Повтор отправит прежние данные без дублирования действия."}
              </AlertDescription>
            </Alert>
          ) : null}
          {!loading && !rule && !unknown ? (
            <ErrorState error="Этот переход больше недоступен. Закройте окно и выберите актуальный этап." />
          ) : null}
          {unsupported ? (
            <ErrorState
              title="Не выполнены условия перехода"
              error={
                unsupportedLabels.length === unsupportedFields.length
                  ? `Проверьте ${unsupportedLabels.length === 1 ? "поле" : "поля"} ${unsupportedLabels.join(", ")} в карточке сделки.`
                  : "Проверьте настройки перехода в воронке."
              }
            />
          ) : null}
          {!unknown && !loading ? (
            <FieldGroup className={formFieldGrid}>
              {fields
                .filter((field) => inputs[field])
                .map((field) => (
                  <Field key={field} data-invalid={invalid.includes(field)}>
                    <FieldLabel htmlFor={`transition-${field}`}>
                      {labels[field]}
                    </FieldLabel>
                    {missing
                      .filter(
                        (condition) =>
                          condition.field === field &&
                          condition.op === "equals",
                      )
                      .map((condition, index) => (
                        <p
                          key={`${field}-expected-${index}`}
                          className="text-sm text-muted-foreground"
                        >
                          {field === "refusal_reason_id"
                            ? "Нужно выбрать"
                            : "Нужно значение"}
                          : «
                          {field === "refusal_reason_id" ? (
                            <ReferenceLabel
                              module="decline_reasons"
                              value={String(condition.value ?? "")}
                            />
                          ) : (
                            conditionValueText(condition.value)
                          )}
                          »
                        </p>
                      ))}
                    {field === "refusal_reason_id" ? (
                      <ReferencePicker
                        id={`transition-${field}`}
                        module="decline_reasons"
                        label="Причина отказа"
                        value={String(request.declineReasonId ?? "")}
                        filters={{ "filter.active": "true" }}
                        disabled={pending}
                        invalid={invalid.includes(field)}
                        onChange={(value) =>
                          setRequest((current) => ({
                            ...current,
                            declineReasonId: value,
                          }))
                        }
                      />
                    ) : field === "next_contact_at" ? (
                      <DateTimePicker
                        timeZone={zone}
                        id={`transition-${field}`}
                        required
                        disabled={pending}
                        aria-invalid={invalid.includes(field)}
                        value={localContact}
                        onChange={(value) => setLocalContact(value)}
                      />
                    ) : (
                      <Textarea
                        id={`transition-${field}`}
                        required
                        disabled={pending}
                        aria-invalid={invalid.includes(field)}
                        value={String(request[inputs[field]] ?? "")}
                        onChange={(event) =>
                          setRequest((current) => ({
                            ...current,
                            [inputs[field]]: event.target.value,
                          }))
                        }
                      />
                    )}
                  </Field>
                ))}
            </FieldGroup>
          ) : null}
          {conflict ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void refresh()}
            >
              Обновить сделку
            </Button>
          ) : null}
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Отмена
            </Button>
            {!changedContext ? (
              <Button
                type="submit"
                disabled={
                  pending ||
                  !!saved.error ||
                  conflict ||
                  (!unknown && (loading || !!readError || !rule || unsupported))
                }
              >
                {pending
                  ? "Сохраняем…"
                  : unknown
                    ? "Повторить сохранённый запрос"
                    : "Перевести"}
              </Button>
            ) : null}
          </SheetFooter>
        </form>
      </FormSheetContent>
    </Sheet>
  );
}
