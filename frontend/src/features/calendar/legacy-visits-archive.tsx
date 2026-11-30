"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { ApiError, api, executeAction } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { Dialog } from "@/components/ui/dialog";
import { VisitDialogContent } from "@/features/visits/visit-dialog-content";
import { VisitClientSummary } from "@/features/visits/visit-client-summary";
import { VisitItemsCards } from "@/features/visits/visit-items";
import { legacyDisplayClientId, legacyDisplayItems } from "./legacy-visit-presentation";
import { VisitCardBody } from "@/features/visits/visit-card-body";
import { VisitPackages } from "@/features/visits/visit-packages";
import { VisitCertificates } from "@/features/visits/visit-certificates";
import { VisitHistory } from "@/features/visits/visit-history";
import { LegacyVisitCorrectionForm } from "./legacy-visit-correction-form";
import { LegacyStatusControls } from "./legacy-status-controls";
import { validSourceStatusScope, buildSourceStatusRequest } from "./legacy-status-model";
import {
  buildCorrectionRequest,
  canReloadLegacyCorrection,
  confirmedCorrectionResult,
  correctionDraft,
  correctionIntentScope,
  effectiveLegacyValues,
  sourceServiceNames,
  sourcePaymentLabel,
  sourceLocalDateLabel,
  sourceVisitValue,
  validCorrectionRequest,
  type CorrectionDraft,
  type CorrectionErrors,
  type CorrectionRequest,
} from "./legacy-visit-correction";

export function legacyServiceSummary(value: unknown): string {
  return sourceServiceNames(value).join(", ") || "Услуги не указаны";
}

export function effectiveLegacyServiceSummary(record: RecordData): string {
  return (
    effectiveLegacyValues(record).serviceNames.join(", ") || "Услуги не указаны"
  );
}

export function LegacyVisitDetail({
  record,
  selectionScope,
  onClose,
  onClientOpen,
  onSaved,
}: {
  record: RecordData;
  selectionScope: string;
  onClose: () => void;
  onClientOpen?: (id: string) => void;
  onSaved: (
    record: RecordData,
    expectedRevision: number,
    selectionScope: string,
  ) => boolean | void;
}) {
  const { identity, networkId, branchId: selectedBranchId, schema, branches } = useWorkspace();
  const branchId = String(record.branch_id);
  const branch = branches.find((item) => item.recordID === branchId);
  const intentScope = useMemo(
    () =>
      correctionIntentScope(
        identity.userId,
        networkId,
        branchId,
        record.recordID,
      ),
    [identity.userId, networkId, branchId, record.recordID],
  );
  const [visibleRecord, setVisibleRecord] = useState(record);
  const [draft, setDraft] = useState<CorrectionDraft>(() =>
    correctionDraft(record),
  );
  const [intent, setIntent] = useState<Intent | null>(null);
  const [intentLoaded, setIntentLoaded] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [editing, setEditing] = useState(false);
  const [statusChoice, setStatusChoice] = useState("");
  const [statusReason, setStatusReason] = useState("");
  const statusReasonId = useId();
  const [pending, setPending] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [readUnavailable, setReadUnavailable] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<CorrectionErrors>({});
  const alive = useRef(true);
  const returnFocus = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const intentContext = JSON.stringify(intentScope);
  const intentContextRef = useRef(intentContext);
  const contextGenerationRef = useRef(0);
  if (intentContextRef.current !== intentContext) {
    intentContextRef.current = intentContext;
    contextGenerationRef.current += 1;
  }
  const busy = useRef(false);
  const currentRecord = useRef(visibleRecord);
  currentRecord.current = visibleRecord;
  const validScope = validSourceStatusScope(record, networkId, selectedBranchId, branches.map((row) => row.recordID), schema);
  const canEdit = validScope && schema.permissions.actions.includes("WF-34");
  const canReadContacts =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("client_contacts");
  const effective = effectiveLegacyValues(visibleRecord);
  const displayItems = legacyDisplayItems(visibleRecord);
  const unknown = intent?.state === "unknown";
  const canReadModule = (handle: string) => schema.modules.some((module) => module.handle === handle) && (!schema.permissions.readableModules || schema.permissions.readableModules.includes(handle));
  const liveReadScope = JSON.stringify([selectionScope, identity.userId, networkId, selectedBranchId, record.recordID, record.revision, validScope, canEdit, schema.actor.id, schema.actor.branches, schema.actor.roles, schema.actor.employeeId, schema.actor.superuser, canReadModule("clients"), canReadModule("client_contacts"), canReadModule("employees")]);
  const liveReadScopeRef = useRef(liveReadScope);
  const liveReadGenerationRef = useRef(0);
  if (liveReadScopeRef.current !== liveReadScope) {
    liveReadScopeRef.current = liveReadScope;
    liveReadGenerationRef.current += 1;
  }

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    try {
      setIntent(
        readIntent(sessionStorage, intentScope, (request) =>
          validCorrectionRequest(request, networkId, record.recordID),
        ),
      );
    } catch (failure) {
      setStorageError(
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённую операцию",
      );
    }
    setIntentLoaded(true);
  }, [intentScope, networkId, record.recordID]);
  useEffect(() => {
    if (
      record.recordID === visibleRecord.recordID &&
      record.revision > visibleRecord.revision &&
      !busy.current
    ) {
      if (editing || statusChoice) {
        setConflict(true);
        setError(
          "Запись изменилась во время редактирования. Загрузите актуальную версию перед сохранением.",
        );
      } else {
        setVisibleRecord(record);
        setDraft(correctionDraft(record));
      }
    }
  }, [record, visibleRecord.recordID, visibleRecord.revision, editing, statusChoice, pending]);

  async function submit(request: CorrectionRequest) {
    if (busy.current || storageError || !canEdit) return;
    busy.current = true;
    setPending(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    const requestContext = intentContext;
    const requestGeneration = contextGenerationRef.current;
    const requestReadScope = liveReadScope;
    const requestReadGeneration = liveReadGenerationRef.current;
    const currentRequest = () =>
      alive.current &&
      intentContextRef.current === requestContext &&
      contextGenerationRef.current === requestGeneration &&
      liveReadScopeRef.current === requestReadScope &&
      liveReadGenerationRef.current === requestReadGeneration;
    let operation: Intent;
    try {
      operation = prepareIntent(
        intentScope,
        request as unknown as Record<string, unknown>,
        intent,
      );
      persistIntent(sessionStorage, operation);
      setIntent(operation);
    } catch (failure) {
      if (alive.current)
        setStorageError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить операцию для безопасного повтора",
        );
      busy.current = false;
      if (alive.current) setPending(false);
      return;
    }
    try {
      const outcome = await executeAction(
        "WF-34",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!currentRequest()) return;
      let updated = confirmedCorrectionResult(
        outcome,
        request.legacyVisitId,
        request.expectedRevision,
        branchId,
        networkId,
      );
      if (!updated)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил результат. Повторите сохранённый запрос.",
        );
      try {
        if (!settleIntent(sessionStorage, operation, "clear", currentRequest()))
          return;
      } catch {
        if (alive.current)
          toast.warning(
            "Изменение сохранено, но браузер не удалил запрос для повтора.",
          );
      }
      if (!alive.current) return;
      setIntent(null);
      if (
        currentRecord.current.recordID !== request.legacyVisitId ||
        currentRecord.current.revision !== request.expectedRevision
      ) {
        setConflict(true);
        setError(
          "Сохранение подтверждено, но открытая версия записи изменилась. Загрузите актуальную версию.",
        );
        return;
      }
      if (wasUnknown) {
        try {
          const fresh = await api<RecordData>(
            `/v1/records/legacy_visits/${encodeURIComponent(request.legacyVisitId)}?networkId=${encodeURIComponent(networkId)}`,
          );
          if (!currentRequest()) return;
          if (
            fresh.module !== "legacy_visits" ||
            fresh.recordID !== request.legacyVisitId ||
            fresh.network_id !== networkId ||
            fresh.branch_id !== branchId ||
            !Number.isSafeInteger(fresh.revision) ||
            fresh.revision < updated.revision ||
            fresh.visit_id ||
            !validSourceStatusScope(fresh, networkId, selectedBranchId, branches.map((row) => row.recordID), schema)
          ) throw new Error("Запись изменилась");
          if (currentRecord.current.recordID !== request.legacyVisitId || currentRecord.current.revision !== request.expectedRevision) return;
          updated = fresh;
        } catch {
          if (!currentRequest()) return;
          onClose();
          toast.info("Изменение сохранено. Откройте запись заново, чтобы увидеть актуальные данные.");
          return;
        }
      }
      try {
        if (
          onSaved(updated, request.expectedRevision, selectionScope) === false
        )
          return;
      } catch {
        toast.info(
          "Изменения сохранены. Обновите журнал, чтобы увидеть их в списке.",
        );
        return;
      }
      setVisibleRecord(updated);
      setDraft(correctionDraft(updated));
      setEditing(false);
      setStatusChoice("");
      setStatusReason("");
      setConflict(false);
      setFieldErrors({});
      toast.success("Запись сохранена");
    } catch (failure) {
      if (!currentRequest()) return;
      if (retainsUnresolvedIntent(failure, wasUnknown)) {
        setEditing(false);
      } else {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          if (
            !settleIntent(
              sessionStorage,
              operation,
              "rejected",
              currentRequest(),
            )
          )
            return;
          setIntent(rejected);
        } catch {
          setStorageError(
            "Браузер не смог обновить сохранённую операцию. Проверьте результат перед повтором.",
          );
        }
        const revisionConflict =
          failure instanceof ApiError &&
          failure.status === 409 &&
          failure.code === "REVISION_CONFLICT";
        setConflict(revisionConflict);
        setError(
          revisionConflict
            ? "Запись уже изменена. Загрузите актуальную версию и проверьте изменения перед новой попыткой."
            : failure instanceof Error
              ? failure.message
              : "Не удалось сохранить запись",
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }

  const save = () => {
    if (pending || reloading || conflict || unknown) return;
    const built = buildCorrectionRequest(visibleRecord, draft, networkId);
    setFieldErrors(built.errors);
    if (built.request) void submit(built.request);
  };
  const saveStatus = () => {
    if (!statusChoice || pending || reloading || conflict || unknown || !canEdit) return;
    const built = buildSourceStatusRequest(visibleRecord, networkId, statusChoice, statusReason);
    setFieldErrors(built.errors);
    if (built.request) void submit(built.request);
  };
  const retry = () => {
    if (!intent || intent.state !== "unknown" || reloading || pending || !canEdit) return;
    const request = intent.request as Record<string, unknown>;
    if (!validCorrectionRequest(request, networkId, visibleRecord.recordID)) {
      setStorageError(
        "Сохранённый запрос не соответствует текущей записи. Проверьте результат вручную.",
      );
      return;
    }
    void submit(request);
  };
  const reload = async () => {
    if (!canReloadLegacyCorrection({ intentLoaded, storageError: Boolean(storageError), intentState: intent?.state, pending, reloading })) return;
    setReloading(true);
    setError("");
    const readScope = liveReadScope;
    const readGeneration = liveReadGenerationRef.current;
    const isCurrentRead = () => alive.current && liveReadScopeRef.current === readScope && liveReadGenerationRef.current === readGeneration;
    try {
      const fresh = await api<RecordData>(
        `/v1/records/legacy_visits/${encodeURIComponent(visibleRecord.recordID)}?networkId=${encodeURIComponent(networkId)}`,
      );
      if (!isCurrentRead()) return;
      if (
        fresh.module !== "legacy_visits" ||
        fresh.recordID !== visibleRecord.recordID ||
        String(fresh.branch_id) !== branchId ||
        String(fresh.network_id) !== networkId ||
        !Number.isSafeInteger(fresh.revision) ||
        fresh.revision < visibleRecord.revision ||
        Boolean(fresh.visit_id) ||
        !validSourceStatusScope(fresh, networkId, selectedBranchId, branches.map((row) => row.recordID), schema)
      ) {
        setReadUnavailable(true);
        onClose();
        return;
      }
      const savedIntent = readIntent(sessionStorage, intentScope, (request) => validCorrectionRequest(request, networkId, visibleRecord.recordID));
      if (savedIntent?.state === "unknown") { setIntent(savedIntent); return; }
      clearIntent(sessionStorage, intentScope);
      setIntent(null);
      try {
        if (onSaved(fresh, visibleRecord.revision, selectionScope) === false)
          return;
      } catch {
        toast.info(
          "Актуальная запись загружена. Обновите журнал, если список ещё не изменился.",
        );
        return;
      }
      setVisibleRecord(fresh);
      setDraft(correctionDraft(fresh));
      setStatusChoice("");
      setStatusReason("");
      setFieldErrors({});
      setConflict(false);
      setError("");
    } catch (failure) {
      if (!isCurrentRead()) return;
      if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
        setReadUnavailable(true);
        onClose();
        return;
      }
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось загрузить актуальную запись",
      );
    } finally {
      if (alive.current) setReloading(false);
    }
  };

  if (!validScope || readUnavailable) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <VisitDialogContent
        title="Запись"
        showCloseButton={!pending}
        onCloseAutoFocus={(event) => {
          if (returnFocus.current?.isConnected) {
            event.preventDefault();
            returnFocus.current.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <div
          className={
            editing
              ? "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4 sm:p-6"
              : "flex min-h-0 flex-1 flex-col overflow-hidden"
          }
        >
          {storageError ? (
            <Alert variant="destructive">
              <AlertTitle>Сохранение заблокировано</AlertTitle>
              <AlertDescription>{storageError}</AlertDescription>
            </Alert>
          ) : null}
          {unknown && !storageError ? (
            <Alert>
              <AlertTitle>Итог предыдущего сохранения неизвестен</AlertTitle>
              <AlertDescription>
                Повторите сохранение, чтобы проверить результат.
              </AlertDescription>
              <Button
                type="button"
                variant="outline"
                className="mt-3 h-auto min-h-10 max-w-full self-start whitespace-normal py-2"
                disabled={pending || !canEdit}
                onClick={retry}
              >
                {pending ? (
                  <LoaderCircle
                    data-icon="inline-start"
                    className="animate-spin"
                  />
                ) : null}
                Повторить тот же запрос
              </Button>
            </Alert>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>
                {conflict ? "Конфликт версии" : "Не удалось сохранить"}
              </AlertTitle>
              <AlertDescription>{error}</AlertDescription>
              {conflict ? (
                <Button
                  type="button"
                  variant="outline"
                  className="mt-3 h-auto min-h-10 max-w-full self-start whitespace-normal py-2"
                  disabled={!canReloadLegacyCorrection({ intentLoaded, storageError: Boolean(storageError), intentState: intent?.state, pending, reloading })}
                  onClick={() => void reload()}
                >
                  {reloading ? (
                    <LoaderCircle
                      data-icon="inline-start"
                      className="animate-spin"
                    />
                  ) : null}
                  Загрузить актуальную версию и сбросить форму
                </Button>
              ) : null}
            </Alert>
          ) : null}
          {editing && !unknown && !storageError ? (
            <LegacyVisitCorrectionForm
              record={visibleRecord}
              draft={draft}
              errors={fieldErrors}
              pending={pending}
              blocked={conflict || reloading || !canEdit}
              onChange={(next) => {
                setDraft(next);
                setFieldErrors({});
                setError("");
              }}
              onSubmit={save}
              onCancel={() => {
                setEditing(false);
                setDraft(correctionDraft(visibleRecord));
                setFieldErrors({});
                setError("");
              }}
            />
          ) : (
            <VisitCardBody
              left={
                <>
                  <h3 className="text-lg font-semibold tabular-nums">
                    {sourceLocalDateLabel(effective.startsAtLocal)}
                  </h3>
                  <dl className="flex flex-col gap-3 text-sm">
                    <div>
                      <dt className="text-muted-foreground">Окончание</dt>
                      <dd>Не указано</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Длительность</dt>
                      <dd>Не указана</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Сотрудник</dt>
                      <dd className="wrap-anywhere">
                        {effective.employeeName || "Не указан"}
                      </dd>
                    </div>
                    {sourceVisitValue(visibleRecord, "specialization") ? (
                      <div>
                        <dt className="text-muted-foreground">Специализация по данным записи</dt>
                        <dd className="wrap-anywhere">
                          {sourceVisitValue(visibleRecord, "specialization")}
                        </dd>
                      </div>
                    ) : null}
                    <div>
                      <dt className="text-muted-foreground">Филиал</dt>
                      <dd className="wrap-anywhere">
                        {branch ? recordLabel(branch) : "Не указан"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Комментарий</dt>
                      <dd className="wrap-anywhere">
                        {effective.note || "Нет данных"}
                      </dd>
                    </div>
                  </dl>
                  {canEdit &&
                  intentLoaded &&
                  !unknown &&
                  !storageError &&
                !conflict &&
                !statusChoice ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="self-start"
                      onClick={() => {
                        setDraft(correctionDraft(visibleRecord));
                        setFieldErrors({});
                        setEditing(true);
                      }}
                    >
                      Изменить данные записи
                    </Button>
                  ) : null}
                </>
              }
              status={
                <>
                  <LegacyStatusControls value={effective.status} disabled={!canEdit || !intentLoaded || pending || reloading || unknown || Boolean(storageError) || conflict || Boolean(statusChoice)} onSelect={(value) => { setStatusChoice(value); setStatusReason(""); setFieldErrors({}); setError(""); }} />
                  {statusChoice && !unknown ? (
                    <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); saveStatus(); }}>
                      <p className="text-sm">Новый статус: {statusChoice}</p>
                      <Field data-invalid={Boolean(fieldErrors.reason)}><FieldLabel htmlFor={statusReasonId}>Причина изменения</FieldLabel><Textarea id={statusReasonId} value={statusReason} maxLength={1000} disabled={pending || !canEdit} aria-invalid={Boolean(fieldErrors.reason)} onChange={(event) => setStatusReason(event.target.value)} /></Field>
                      {fieldErrors.reason || fieldErrors.status || fieldErrors.form ? <p role="alert" className="text-sm text-destructive">{fieldErrors.reason ?? fieldErrors.status ?? fieldErrors.form}</p> : null}
                      <div className="flex gap-2"><Button type="button" variant="outline" disabled={pending} onClick={() => { setStatusChoice(""); setFieldErrors({}); }}>Отмена</Button><Button type="submit" disabled={pending || !canEdit || conflict || reloading}>Сохранить статус</Button></div>
                    </form>
                  ) : null}
                </>
              }
              services={
                <>
                  <h3 className="mb-3 font-semibold">Услуги</h3>
                  {displayItems.length ? (
                    <VisitItemsCards items={displayItems} />
                  ) : <p className="text-sm text-muted-foreground">Услуги не указаны</p>}
                </>
              }
              payment={
                <dl className="text-sm">
                  <div>
                    <dt className="text-muted-foreground">
                      {sourcePaymentLabel(visibleRecord)
                        ? "Оплата по данным записи"
                        : "Оплата"}
                    </dt>
                    <dd className="wrap-anywhere">
                      {sourcePaymentLabel(visibleRecord) || "Нет данных"}
                    </dd>
                  </div>
                </dl>
              }
              details={
                <dl className="flex flex-col gap-4 text-sm">
                  {(["information_status", "information_name", "information_date"] as const).some((field) => sourceVisitValue(visibleRecord, field)) ? (
                    <div>
                      <dt className="text-muted-foreground">Информация</dt>
                      <dd><dl className="mt-1 flex flex-col gap-1">
                        {([ ["information_status", "Статус"], ["information_name", "Имя"], ["information_date", "Дата"] ] as const).map(([field, label]) => sourceVisitValue(visibleRecord, field) ? (
                          <div key={field}><dt className="text-muted-foreground">{label}</dt><dd className="wrap-anywhere">{sourceVisitValue(visibleRecord, field)}</dd></div>
                        ) : null)}
                      </dl></dd>
                    </div>
                  ) : null}
                  {sourceVisitValue(visibleRecord, "source") ? (
                    <div>
                      <dt className="text-muted-foreground">Источник</dt>
                      <dd className="wrap-anywhere">
                        {sourceVisitValue(visibleRecord, "source")}
                      </dd>
                    </div>
                  ) : null}
                  {sourceVisitValue(visibleRecord, "created_by") ? (
                    <div>
                      <dt className="text-muted-foreground">Автор записи</dt>
                      <dd className="wrap-anywhere">
                        {sourceVisitValue(visibleRecord, "created_by")}
                      </dd>
                    </div>
                  ) : null}
                  {sourceVisitValue(visibleRecord, "created_at_local") ? (
                    <div>
                      <dt className="text-muted-foreground">Создана</dt>
                      <dd className="wrap-anywhere">
                        {sourceVisitValue(
                          visibleRecord,
                          "created_at_local",
                        ).replace("T", " ")}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              }
              history={<VisitHistory record={visibleRecord} />}
              client={
                <>
                  {legacyDisplayClientId(visibleRecord) ? (
                    <VisitClientSummary record={visibleRecord} onClientOpen={onClientOpen} />
                  ) : (
                  <Card size="sm" className="min-w-0" aria-label="Клиент записи">
                    <CardHeader><CardTitle><h3>Клиент записи</h3></CardTitle></CardHeader>
                    <CardContent>
                    <p className="wrap-anywhere">
                      {effective.clientName || "Не указан"}
                    </p>
                    {canReadContacts &&
                    (sourceVisitValue(visibleRecord, "phone") ||
                      sourceVisitValue(visibleRecord, "email")) ? (
                      <dl className="mt-3 flex flex-col gap-2 text-sm">
                        {sourceVisitValue(visibleRecord, "phone") ? (
                          <div>
                            <dt className="text-muted-foreground">
                              Телефон по данным записи
                            </dt>
                            <dd className="wrap-anywhere">
                              {sourceVisitValue(visibleRecord, "phone")}
                            </dd>
                          </div>
                        ) : null}
                        {sourceVisitValue(visibleRecord, "email") ? (
                          <div>
                            <dt className="text-muted-foreground">
                              Email по данным записи
                            </dt>
                            <dd className="wrap-anywhere">
                              {sourceVisitValue(visibleRecord, "email")}
                            </dd>
                          </div>
                        ) : null}
                      </dl>
                    ) : null}
                    {sourceVisitValue(visibleRecord, "client_category") ? (
                      <div className="mt-3 text-sm">
                        <span className="text-muted-foreground">
                          Категория по данным записи
                        </span>
                        <p className="wrap-anywhere">
                          {sourceVisitValue(visibleRecord, "client_category")}
                        </p>
                      </div>
                    ) : null}
                    {effective.clientId && onClientOpen ? (
                      <div className="mt-3 flex flex-col items-start gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-auto min-h-9 max-w-full whitespace-normal py-2 text-left"
                          disabled={pending}
                          onClick={() => onClientOpen?.(effective.clientId)}
                        >
                          Открыть карточку клиента
                        </Button>
                      </div>
                    ) : !effective.clientId &&
                      visibleRecord.client_candidate_id &&
                      onClientOpen ? (
                      <div className="mt-3 flex flex-col items-start gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-auto min-h-9 max-w-full whitespace-normal py-2 text-left"
                          disabled={pending}
                          onClick={() =>
                            onClientOpen?.(
                              String(visibleRecord.client_candidate_id),
                            )
                          }
                        >
                          Открыть карточку клиента для сверки
                        </Button>
                        <span className="text-xs text-muted-foreground">
                          Связь с клиентом не подтверждена
                        </span>
                      </div>
                    ) : null}
                    </CardContent>
                  </Card>
                  )}
                  <div className="mt-5 flex flex-col gap-5">
                    <VisitPackages record={visibleRecord} />
                    <VisitCertificates record={visibleRecord} />
                  </div>
                </>
              }
            />
          )}
        </div>
      </VisitDialogContent>
    </Dialog>
  );
}
