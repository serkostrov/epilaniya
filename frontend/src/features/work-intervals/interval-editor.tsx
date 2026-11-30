"use client";

import Link from "next/link";
import { employeeScheduleHref } from "@/features/calendar/employee-schedule-link";
import { DateTimePicker } from "@/components/shared/date-time-picker";

import { useEffect, useId, useRef, useState } from "react";
import useSWR from "swr";
import { LoaderCircle } from "lucide-react";
import { api } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import { Sheet, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { recordLabel } from "@/lib/format";
import {
  assignedEmployees,
  buildIntervalRequest,
  intervalDraft,
  intervalKinds,
  intervalScope,
  intervalWorkflow,
  loadAssignments,
  requestDraft,
  validIntervalRequest,
  type IntervalDraft,
} from "./model";
import { IntervalSession } from "./session";

export function IntervalEditor({
  record,
  defaultEmployeeId,
  employeeWorkBranchId,
  settingsOnly,
  onClose,
  onSaved,
}: {
  record?: RecordData;
  defaultEmployeeId?: string;
  employeeWorkBranchId?: string;
  settingsOnly?: boolean;
  onClose: () => void;
  onSaved: (record: RecordData, expectedRevision: number) => void;
}) {
  const { branchId, branches, identity, networkId } = useWorkspace();
  const [selectedBranch, setSelectedBranch] = useState(
    String(
      record?.branch_id ??
        employeeWorkBranchId ??
        (branchId || branches[0]?.recordID || ""),
    ),
  );
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<RecordData>();
  const [loadError, setLoadError] = useState("");
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    if (!record) return;
    let active = true;
    setLoaded(undefined);
    setLoadError("");
    void api<RecordData>(
      `/v1/records/work_intervals/${record.recordID}?networkId=${networkId}`,
    )
      .then((fresh) => {
        if (
          fresh.recordID !== record.recordID ||
          fresh.network_id !== networkId ||
          fresh.branch_id !== record.branch_id
        )
          throw new Error(
            "Принадлежность интервала изменилась. Обновите список.",
          );
        if (active) setLoaded(fresh);
      })
      .catch((failure: unknown) => {
        if (active)
          setLoadError(
            failure instanceof Error
              ? failure.message
              : "Не удалось прочитать интервал",
          );
      });
    return () => {
      active = false;
    };
  }, [networkId, record?.recordID, record?.branch_id, reload]);
  const scope = `${identity.userId}:${networkId}:${branchId}:${selectedBranch}:${record?.recordID ?? `new:${defaultEmployeeId ?? ""}:${employeeWorkBranchId ?? ""}`}:${reload}`;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !locked) onClose();
      }}
    >
      <FormSheetContent
        className="overflow-y-auto"
        aria-describedby={undefined}
        showCloseButton={!locked}
        onEscapeKeyDown={(event) => {
          if (locked) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (locked) event.preventDefault();
        }}
      >
        <SheetHeader>
          <SheetTitle>
            {record
              ? "Рабочий интервал"
              : employeeWorkBranchId
                ? "Рабочее время сотрудника"
                : "Новый интервал"}
          </SheetTitle>
        </SheetHeader>
        <div className="px-4 pb-6">
          {loadError ? (
            <Alert variant="destructive">
              <AlertDescription>
                {loadError}
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setReload((value) => value + 1)}
                >
                  Повторить загрузку
                </Button>
              </AlertDescription>
            </Alert>
          ) : record && !loaded ? (
            <p role="status">Загрузка интервала…</p>
          ) : (
            <IntervalForm
              key={scope}
              branchId={selectedBranch}
              record={loaded}
              defaultEmployeeId={defaultEmployeeId}
              employeeWork={Boolean(employeeWorkBranchId)}
              settingsOnly={settingsOnly}
              onBranchChange={setSelectedBranch}
              onClose={onClose}
              onSaved={onSaved}
              onPending={setLocked}
              onReload={() => setReload((value) => value + 1)}
            />
          )}
        </div>
      </FormSheetContent>
    </Sheet>
  );
}

function IntervalForm({
  branchId,
  record,
  defaultEmployeeId,
  employeeWork,
  settingsOnly,
  onBranchChange,
  onClose,
  onSaved,
  onPending,
  onReload,
}: {
  branchId: string;
  record?: RecordData;
  defaultEmployeeId?: string;
  employeeWork?: boolean;
  settingsOnly?: boolean;
  onBranchChange: (branchId: string) => void;
  onClose: () => void;
  onSaved: (record: RecordData, expectedRevision: number) => void;
  onPending: (pending: boolean) => void;
  onReload: () => void;
}) {
  const { networkId, identity, branches, schema } = useWorkspace();
  const id = useId();
  const branch = branches.find((item) => item.recordID === branchId);
  const zone = String(branch?.timezone ?? "UTC");
  const workflow = intervalWorkflow(schema);
  const [draft, setDraft] = useState<IntervalDraft>(() => ({
    ...intervalDraft(record, zone),
    ...(!record && defaultEmployeeId
      ? { target: "employee" as const, employeeId: defaultEmployeeId }
      : {}),
    ...(!record && employeeWork
      ? { target: "employee" as const, kind: "work" }
      : !record && settingsOnly
        ? { kind: "absence" }
        : {}),
  }));
  const [session, setSession] = useState<IntervalSession>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const active = useRef(false);
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    record,
    ...(!record && defaultEmployeeId ? { employeeId: defaultEmployeeId } : {}),
    ...(!record && employeeWork ? { employeeWork: true } : {}),
  };
  useEffect(() => {
    active.current = true;
    if (!workflow || !branch)
      return () => {
        active.current = false;
      };
    let current: IntervalSession | undefined;
    try {
      current = new IntervalSession(
        intervalScope(context),
        sessionStorage,
        (request) =>
          validIntervalRequest(request, context, workflow.inputSchema),
      );
      setSession(current);
      if (current.intent?.state === "unknown") {
        setDraft(requestDraft(current.intent.request, zone));
        setUnknown(true);
      }
    } catch (failure) {
      setStorageError(
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённую операцию",
      );
    }
    return () => {
      active.current = false;
      current?.stop();
    };
    // The parent remounts this form for user, network, branch, entity and explicit reload.
    // Permissions are part of the page scope, so revocation also disposes the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const assignments = useSWR(
    branch && workflow
      ? ["interval-assignments", identity.userId, networkId, branchId]
      : null,
    () => loadAssignments(networkId, branchId),
  );
  const allowedEmployees = assignments.error
    ? []
    : assignedEmployees(
        employeeWork
          ? (assignments.data ?? []).filter(
              (assignment) => assignment.can_receive_visits === true,
            )
          : (assignments.data ?? []),
        branchId,
        draft.startsAt,
        draft.endsAt,
        zone,
      );
  const blocked =
    pending ||
    unknown ||
    conflict ||
    Boolean(storageError) ||
    !workflow ||
    !session ||
    !branch;
  const change = (field: keyof IntervalDraft, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setErrors({});
    setError("");
  };
  const submit = async () => {
    if (
      !session ||
      session.pending ||
      pending ||
      !workflow ||
      !branch ||
      storageError ||
      conflict
    )
      return;
    let request =
      session.intent?.state === "unknown" ? session.intent.request : undefined;
    if (!request) {
      const built = buildIntervalRequest(
        draft,
        context,
        zone,
        workflow.inputSchema,
      );
      if (
        draft.target === "employee" &&
        (assignments.error ||
          !assignments.data ||
          !allowedEmployees.includes(draft.employeeId))
      )
        built.errors.employeeId = employeeWork
          ? "Выберите сотрудника, принимающего записи в этом филиале на весь период"
          : "Выберите сотрудника с назначением на весь период в этом филиале";
      if (
        settingsOnly &&
        draft.target === "employee" &&
        (draft.kind === "work" || draft.kind === "break")
      )
        built.errors.kind =
          "Рабочее время и перерывы редактируются в расписании сотрудников";
      setErrors(built.errors);
      if (Object.keys(built.errors).length) return;
      request = built.request;
    }
    setPending(true);
    onPending(true);
    setError("");
    const result = await session.submit(request);
    if (!active.current || "ignored" in result) return;
    setPending(false);
    onPending(false);
    setUnknown(session.intent?.state === "unknown");
    if ("record" in result) {
      onSaved(result.record, Number(request.expectedRevision ?? 0));
      onClose();
    } else {
      setError(result.error);
      setConflict(result.conflict);
    }
  };
  const fieldError = (name: string) =>
    errors[name] ? <FieldError>{errors[name]}</FieldError> : null;
  if (
    settingsOnly &&
    record?.employee_id &&
    (record.kind === "work" || record.kind === "break") &&
    session &&
    !unknown
  ) {
    return (
      <div className="flex flex-col items-start gap-4">
        <p>Рабочее время и перерывы редактируются в расписании сотрудников.</p>
        <Button asChild>
          <Link
            href={employeeScheduleHref({
              branchId,
              employeeId: String(record.employee_id),
              date: intervalDraft(record, zone).startsAt.slice(0, 10),
            })}
          >
            Открыть расписание сотрудника
          </Link>
        </Button>
      </div>
    );
  }
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {storageError || error || errors.form ? (
        <Alert variant="destructive">
          <AlertDescription>
            {storageError || error || errors.form}
          </AlertDescription>
        </Alert>
      ) : null}
      {unknown && !pending ? (
        <Alert>
          <AlertDescription>
            Итог предыдущего запроса неизвестен. Повторите его без изменений.
          </AlertDescription>
        </Alert>
      ) : null}
      <FieldGroup className={formFieldGrid}>
        <Field>
          <FieldLabel htmlFor={`${id}-branch`}>Филиал</FieldLabel>
          <NativeSelect
            id={`${id}-branch`}
            value={branchId}
            disabled={Boolean(record) || employeeWork || blocked}
            onChange={(event) => onBranchChange(event.target.value)}
          >
            {!branchId ? (
              <NativeSelectOption value="">Выберите филиал</NativeSelectOption>
            ) : null}
            {branches.map((item) => (
              <NativeSelectOption key={item.recordID} value={item.recordID}>
                {recordLabel(item)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <FieldGroup className="lg:col-span-2 lg:grid lg:grid-cols-2">
          {(["startsAt", "endsAt"] as const).map((name) => (
            <Field key={name} data-invalid={Boolean(errors[name])}>
              <FieldLabel htmlFor={`${id}-${name}`}>
                {name === "startsAt" ? "Начало" : "Окончание"} ({zone})
              </FieldLabel>
              <DateTimePicker
                timeZone={zone}
                id={`${id}-${name}`}
                value={draft[name]}
                disabled={blocked}
                required
                aria-invalid={Boolean(errors[name])}
                onChange={(value) => change(name, value)}
              />
              {fieldError(name)}
            </Field>
          ))}
        </FieldGroup>
        {!employeeWork ? (
          <Field>
            <FieldLabel id={`${id}-target`}>Для кого</FieldLabel>
            <ToggleGroup
              type="single"
              variant="outline"
              aria-labelledby={`${id}-target`}
              value={draft.target}
              disabled={
                Boolean(record) || Boolean(defaultEmployeeId) || blocked
              }
              onValueChange={(value) => {
                if (value) {
                  if (settingsOnly) {
                    setDraft((current) => ({
                      ...current,
                      target: value as IntervalDraft["target"],
                      kind: value === "employee" ? "absence" : "work",
                    }));
                    setErrors({});
                    setError("");
                  } else change("target", value);
                }
              }}
            >
              <ToggleGroupItem value="employee">Сотрудник</ToggleGroupItem>
              <ToggleGroupItem value="resource">Аппарат</ToggleGroupItem>
            </ToggleGroup>
          </Field>
        ) : null}
        {draft.target === "employee" ? (
          <Field data-invalid={Boolean(errors.employeeId)}>
            <FieldLabel htmlFor={`${id}-employee`}>Сотрудник</FieldLabel>
            <ReferencePicker
              id={`${id}-employee`}
              module="employees"
              label="Сотрудник"
              value={draft.employeeId}
              onChange={(value) => change("employeeId", value)}
              disabled={
                Boolean(record) ||
                Boolean(defaultEmployeeId) ||
                blocked ||
                !assignments.data ||
                Boolean(assignments.error)
              }
              invalid={Boolean(errors.employeeId)}
              filters={record ? undefined : { "filter.status": "active" }}
              allowedRecordIds={
                record ? [String(record.employee_id)] : allowedEmployees
              }
            />
            {fieldError("employeeId")}
            {assignments.error ? (
              <FieldError>
                Не удалось загрузить назначения.{" "}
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
        ) : (
          <Field data-invalid={Boolean(errors.resourceId)}>
            <FieldLabel htmlFor={`${id}-resource`}>Аппарат</FieldLabel>
            <ReferencePicker
              id={`${id}-resource`}
              module="resources"
              label="Аппарат"
              value={draft.resourceId}
              onChange={(value) => change("resourceId", value)}
              disabled={Boolean(record) || blocked}
              invalid={Boolean(errors.resourceId)}
              filters={{ "filter.branch_id": branchId }}
            />
            {fieldError("resourceId")}
          </Field>
        )}
        {!employeeWork ? (
          <Field data-invalid={Boolean(errors.kind)}>
            <FieldLabel id={`${id}-kind`}>Вид интервала</FieldLabel>
            <ToggleGroup
              type="single"
              variant="outline"
              className="flex-wrap"
              aria-labelledby={`${id}-kind`}
              value={draft.kind}
              disabled={blocked}
              onValueChange={(value) => {
                if (value) change("kind", value);
              }}
            >
              {Object.entries(intervalKinds)
                .filter(
                  ([kind]) =>
                    !settingsOnly ||
                    draft.target !== "employee" ||
                    (kind !== "work" && kind !== "break") ||
                    (unknown && kind === draft.kind),
                )
                .map(([kind, label]) => (
                  <ToggleGroupItem key={kind} value={kind}>
                    {label}
                  </ToggleGroupItem>
                ))}
            </ToggleGroup>
            {fieldError("kind")}
          </Field>
        ) : null}
        <Field className="lg:col-span-2" data-invalid={Boolean(errors.note)}>
          <FieldLabel htmlFor={`${id}-note`}>Комментарий</FieldLabel>
          <Textarea
            id={`${id}-note`}
            value={draft.note}
            disabled={blocked}
            aria-invalid={Boolean(errors.note)}
            onChange={(event) => change("note", event.target.value)}
          />
          {fieldError("note")}
        </Field>
      </FieldGroup>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onClose}
        >
          Закрыть
        </Button>
        {conflict && !unknown ? (
          <Button type="button" onClick={onReload}>
            Загрузить актуальный интервал
          </Button>
        ) : workflow ? (
          <Button
            type="submit"
            disabled={pending || !session || !branch || Boolean(storageError)}
          >
            {pending ? (
              <LoaderCircle data-icon="inline-start" className="animate-spin" />
            ) : null}
            {unknown
              ? "Повторить запрос"
              : record
                ? "Сохранить"
                : employeeWork
                  ? "Добавить в расписание"
                  : "Создать интервал"}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
