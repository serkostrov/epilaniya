"use client";
import { usePayrollRefresh } from "./use-payroll-read";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, executeAction } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  ReferenceLabel,
  ReferencePicker,
} from "@/features/records/reference-picker";
import {
  readIntent,
  prepareIntent,
  persistIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { validStoredRequest } from "@/features/commands/schema-model";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { PayrollRecords } from "./payroll-records";
import type { PayrollRecordDefinition } from "./payroll-catalog";
import {
  payrollDraftFromValues,
  payrollEditorRequest,
  validPayrollOutcome,
  type PayrollEditorRequest,
} from "./payroll-editor-model";
import {
  canAssignPayroll,
  loadBranchSchemes,
  loadEmployeeAssignments,
  resolveExceptionNames,
  type SchemeChoice,
} from "./payroll-assignment-model";

function formatSchemeDate(value: unknown, timeZone: string) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    return "";
  return new Intl.DateTimeFormat("ru-RU", { timeZone }).format(new Date(value));
}

export function PayrollAssignments({
  tab,
  employeeId,
}: {
  tab: PayrollRecordDefinition;
  employeeId: string;
}) {
  const { schema, identity, networkId, branchId } = useWorkspace();
  const [open, setOpen] = useState(false),
    [refresh, setRefresh] = useState(0);
  return (
    <div className="space-y-4">
      {canAssignPayroll(schema) && (
        <div className="flex justify-end">
          <Button onClick={() => setOpen(true)}>Назначить схему</Button>
        </div>
      )}
      <PayrollRecords key={refresh} tab={tab} employeeId={employeeId} />
      {open && canAssignPayroll(schema) && (
        <AssignmentDialog
          key={JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            schema.actor,
            schema.permissions,
          ])}
          initialEmployee={employeeId}
          onClose={() => setOpen(false)}
          onSuccess={() => {
            setOpen(false);
            setRefresh((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
function AssignmentDialog({
  initialEmployee,
  onClose,
  onSuccess,
}: {
  initialEmployee: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const workspace = useWorkspace();
  const refreshPayroll = usePayrollRefresh();
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: "WF-41",
  };
  const workflow = workspace.schema.workflows.find(
    (item) => item.code === "WF-41",
  )!;
  const [initial] = useState(() => {
    try {
      const intent = readIntent(sessionStorage, scope, (request) =>
        validStoredRequest(workflow.inputSchema, request),
      );
      const values = intent?.request.values as
        Record<string, unknown> | undefined;
      const blocked =
        intent?.state === "unknown" &&
        (intent.request.action !== "assignment_save" ||
          (workspace.branchId && values?.branchId !== workspace.branchId) ||
          (initialEmployee && values?.employeeId !== initialEmployee));
      return {
        intent,
        blocked: Boolean(blocked),
        error: blocked
          ? "Сначала завершите незавершённую операцию в исходном контексте."
          : "",
        values: intent?.state === "unknown" && !blocked ? values : undefined,
      };
    } catch (error) {
      return {
        intent: null,
        blocked: true,
        error: (error as Error).message,
        values: undefined,
      };
    }
  });
  const [draft, setDraft] = useState(() =>
    payrollDraftFromValues(
      initial.values ?? {
        employeeId: initialEmployee,
        branchId: workspace.branchId,
      },
      workspace.timeZone,
    ),
  );
  const [intent, setIntent] = useState<Intent | null>(initial.intent),
    [error, setError] = useState(initial.error),
    [pending, setPending] = useState(false),
    [reload, setReload] = useState(0);
  const [schemeResult, setSchemes] = useState<{
      scope: string;
      rows: SchemeChoice[];
    } | null>(null),
    [assignmentResult, setAssignments] = useState<{
      scope: string;
      rows: RecordData[];
    } | null>(null),
    [schemeError, setSchemeError] = useState(""),
    [assignmentError, setAssignmentError] = useState("");
  const alive = useRef(true),
    busy = useRef(false),
    id = useId();
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setSchemes(null);
    setSchemeError("");
    if (draft.branchId)
      loadBranchSchemes(workspace.networkId, draft.branchId, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted)
            setSchemes({ scope: draft.branchId, rows: value });
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setSchemeError(failure.message);
        });
    return () => controller.abort();
  }, [draft.branchId, workspace.networkId, reload]);
  useEffect(() => {
    const controller = new AbortController();
    setAssignments(null);
    setAssignmentError("");
    if (draft.branchId && draft.employeeId)
      loadEmployeeAssignments(
        workspace.networkId,
        draft.employeeId,
        draft.branchId,
        controller.signal,
      )
        .then((value) => {
          if (!controller.signal.aborted)
            setAssignments({
              scope: JSON.stringify([draft.branchId, draft.employeeId]),
              rows: value,
            });
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setAssignmentError(failure.message);
        });
    return () => controller.abort();
  }, [draft.branchId, draft.employeeId, workspace.networkId, reload]);
  const loadError = schemeError || assignmentError;
  const schemes =
    schemeResult?.scope === draft.branchId ? schemeResult.rows : null;
  const assignments =
    assignmentResult?.scope ===
    JSON.stringify([draft.branchId, draft.employeeId])
      ? assignmentResult.rows
      : null;
  const unknown = intent?.state === "unknown" && !initial.blocked;
  const choice = schemes?.find(
    (item) => item.scheme.recordID === draft.schemeId,
  );
  const [names, setNames] = useState<(string | null)[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setNames([]);
    if (choice)
      resolveExceptionNames(
        workspace.networkId,
        choice,
        workspace.schema,
        controller.signal,
      ).then((value) => {
        if (!controller.signal.aborted) setNames(value);
      });
    return () => controller.abort();
  }, [choice, workspace.networkId, workspace.schema]);
  const disabled = pending || unknown || initial.blocked;
  const edit = (patch: Partial<typeof draft>) => {
    if (!disabled) {
      setDraft((current) => ({ ...current, ...patch }));
      setError("");
    }
  };
  async function save() {
    if (busy.current || initial.blocked) return;
    busy.current = true;
    setPending(true);
    setError("");
    let operation: Intent | null = null,
      received = false;
    try {
      if (
        !draft.employeeId ||
        !draft.branchId ||
        !draft.schemeId ||
        !draft.validFrom
      )
        throw new Error("Заполните сотрудника, филиал, схему и дату начала.");
      if (!unknown && (!choice || !choice.summary || !assignments || loadError))
        throw new Error(
          "Не удалось проверить условия схемы и существующие назначения.",
        );
      const request = unknown
        ? (intent!.request as PayrollEditorRequest)
        : payrollEditorRequest(
            "assignment_save",
            workspace.networkId,
            draft,
            workspace.timeZone,
          );
      if (!validStoredRequest(workflow.inputSchema, request))
        throw new Error("Проверьте поля назначения.");
      const previous = readIntent(sessionStorage, scope, (value) =>
        validStoredRequest(workflow.inputSchema, value),
      );
      operation = prepareIntent(scope, request, previous);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const outcome = await executeAction(
        "WF-41",
        operation.request,
        operation.key,
        scope.userId,
      );
      received = true;
      if (!validPayrollOutcome(outcome, request))
        throw new Error(
          "Сервер не подтвердил назначение. Повторите исходный запрос.",
        );
      const record = outcome.result!.record as RecordData;
      const saved = await api<RecordData>(
        `/v1/records/employee_motivation/${encodeURIComponent(record.recordID)}?networkId=${encodeURIComponent(scope.networkId)}`,
      );
      const values = request.values;
      if (
        saved.employee_id !== values.employeeId ||
        saved.branch_id !== values.branchId ||
        saved.scheme_id !== values.schemeId ||
        saved.valid_from !== values.validFrom ||
        (saved.valid_to || null) !== (values.validTo || null)
      )
        throw new Error(
          "Не удалось подтвердить сохранённое назначение. Повторите исходный запрос.",
        );
      if (!alive.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true))
        throw new Error("Не удалось завершить операцию в исходном контексте.");
      await refreshPayroll();
      if (!alive.current) return;
      onSuccess();
    } catch (failure) {
      if (
        operation &&
        !retainsUnresolvedIntent(failure, unknown, received) &&
        alive.current
      ) {
        settleIntent(sessionStorage, operation, "rejected", true);
        setIntent({ ...operation, state: "rejected" });
      }
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить назначение.",
        );
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !pending) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        aria-describedby={undefined}
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>Назначить схему</DialogTitle>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {unknown && (
            <p role="status">
              Результат неизвестен. Повтор отправит исходное назначение.
            </p>
          )}
          <Field>
            <FieldLabel htmlFor={`${id}-employee`}>Сотрудник</FieldLabel>
            <ReferencePicker
              id={`${id}-employee`}
              module="employees"
              label="Сотрудник"
              value={draft.employeeId}
              onChange={(employeeId) => edit({ employeeId })}
              disabled={disabled}
              allowCreate={false}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-branch`}>Филиал</FieldLabel>
            <NativeSelect
              id={`${id}-branch`}
              value={draft.branchId}
              disabled={disabled || Boolean(workspace.branchId)}
              onChange={(event) =>
                edit({ branchId: event.target.value, schemeId: "" })
              }
            >
              <option value="">Выберите филиал</option>
              {workspace.branches.map((branch) => (
                <option key={branch.recordID} value={branch.recordID}>
                  {recordLabel(branch)}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-scheme`}>Схема</FieldLabel>
            <NativeSelect
              id={`${id}-scheme`}
              value={draft.schemeId}
              disabled={disabled || !schemes}
              onChange={(event) => edit({ schemeId: event.target.value })}
            >
              <option value="">Выберите схему</option>
              {schemes?.map((item) => (
                <option key={item.scheme.recordID} value={item.scheme.recordID}>
                  {recordLabel(item.scheme)}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {loadError && (
            <p role="alert" className="text-sm text-destructive">
              Не удалось загрузить данные: {loadError}{" "}
              <button
                type="button"
                className="underline"
                onClick={() => setReload((value) => value + 1)}
              >
                Повторить загрузку
              </button>
            </p>
          )}
          {choice && (
            <div className="space-y-2 rounded-md border p-3 text-sm">
              {choice.summary ? (
                <p>Базовые ставки: {choice.summary}</p>
              ) : (
                <p>Условия схемы недоступны</p>
              )}
              {formatSchemeDate(
                choice.scheme.effective_from,
                workspace.timeZone,
              ) && (
                <p>
                  Схема действует с{" "}
                  {formatSchemeDate(
                    choice.scheme.effective_from,
                    workspace.timeZone,
                  )}
                  {formatSchemeDate(
                    choice.scheme.effective_to,
                    workspace.timeZone,
                  )
                    ? ` по ${formatSchemeDate(choice.scheme.effective_to, workspace.timeZone)}`
                    : ""}
                </p>
              )}
              {choice.bookingUnconfirmed ? (
                <p>
                  Вознаграждение за создание записи не подтверждено. Расчёт
                  зарплаты требует проверки.
                </p>
              ) : choice.unconfirmed ? (
                <p>
                  Не все условия расчёта подтверждены. Расчёт зарплаты требует
                  проверки.
                </p>
              ) : null}
              {choice.complex && (
                <p>Дополнительные условия требуют просмотра.</p>
              )}
              {choice.exceptions.length > 0 && (
                <details>
                  <summary>Исключения ({choice.exceptions.length})</summary>
                  <ul className="mt-2 list-disc pl-5">
                    {choice.exceptions.map((item, index) => (
                      <li key={index}>
                        {names[index] ??
                          (item.itemId === "0"
                            ? "Название категории недоступно"
                            : item.kind === "services"
                              ? "Название услуги недоступно"
                              : "Название товара недоступно")}
                        : {item.rate}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {choice.basis && <p>{choice.basis}.</p>}
              {choice.deductions.length > 0 && (
                <p>
                  Из базы для расчёта вычитаются: {choice.deductions.join(", ")}
                  .
                </p>
              )}
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${id}-from`}>С даты</FieldLabel>
              <Input
                id={`${id}-from`}
                type="date"
                required
                value={draft.validFrom}
                disabled={disabled}
                onChange={(event) => edit({ validFrom: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-to`}>До даты</FieldLabel>
              <Input
                id={`${id}-to`}
                type="date"
                value={draft.validTo}
                disabled={disabled}
                onChange={(event) => edit({ validTo: event.target.value })}
              />
            </Field>
          </div>
          {assignments && assignments.length > 0 && (
            <div className="text-sm">
              <p className="font-medium">Существующие назначения</p>
              <ul>
                {assignments.map((row) => (
                  <li key={row.recordID}>
                    <ReferenceLabel
                      module="motivation_schemes"
                      value={row.scheme_id}
                    />
                    : {String(row.valid_from)} —{" "}
                    {row.valid_to ? String(row.valid_to) : "без даты окончания"}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              Закрыть
            </Button>
            <Button
              type="submit"
              disabled={
                pending ||
                initial.blocked ||
                (!unknown &&
                  (!choice?.summary || !assignments || Boolean(loadError)))
              }
            >
              {pending
                ? "Сохраняем…"
                : unknown
                  ? "Повторить исходный запрос"
                  : "Назначить"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
