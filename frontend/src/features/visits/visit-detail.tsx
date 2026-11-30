"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import { api } from "@/lib/api";
import { useSWRConfig } from "swr";
import dynamic from "next/dynamic";
import { CalendarClock, History, Pencil, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordLabels, RecordValue } from "@/features/records/record-value";
import {
  actionLabels,
  contextualRequest,
  moduleActions,
} from "@/features/records/catalog";
import { presentationActionVisibility } from "@/features/records/presentation";
import { ClientWorkspaceContent } from "@/features/pages/client-workspace";
import {
  visitPersonLabel,
  visitReferenceId,
} from "@/features/calendar/calendar-visit-model";
import { dateLabel, recordLabel } from "@/lib/format";
import type { ModuleDefinition, RecordData } from "@/lib/types";
import { VisitCompositionTabs } from "./visit-composition-tabs";
import { VisitItems, VisitTotal, useVisitItems } from "./visit-items";
import { VisitInlineClient, VisitInlineRetail } from "./visit-inline-editors";
import { VisitPayment } from "@/features/finance/visit-payment";
import { VisitCategoryNames } from "./visit-categories";
import { VisitLeadLink } from "./visit-lead";
import { visitEditWorkflow } from "./edit-model";
import { VisitClientSummary } from "./visit-client-summary";
import { VisitPackages } from "./visit-packages";
import {
  VisitStatusActions,
  useVisitStatusCatalog,
} from "./visit-status-actions";
import { VisitCancellation } from "./visit-cancellation";
import { VisitComment } from "./visit-comment";
import { VisitCertificates } from "./visit-certificates";
import { VisitHistory } from "./visit-history";
import { LegacyVisitDetail } from "@/features/calendar/legacy-visits-archive";
import { VisitServiceCompletion } from "./visit-service-completion";
import { VisitPaymentState } from "./visit-payment-state";
import { unknownVisitPaymentLabel } from "./visit-payment-fallback";

const VisitCertificateDialog = dynamic(
  () =>
    import("./visit-certificate-dialog").then((m) => m.VisitCertificateDialog),
  { ssr: false },
);

const VisitEditor = dynamic(
  () => import("./visit-editor").then((m) => m.VisitEditor),
  { ssr: false },
);
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then((m) => m.CommandDialog),
  { ssr: false },
);

type Props = {
  module: ModuleDefinition;
  record: RecordData;
  onClose: () => void;
  onRefresh: () => void;
  onClientOpen?: (id: string) => void;
  onReschedule?: (record: RecordData) => void;
  sourceSelectionScope?: string;
  onSourceSaved?: (
    record: RecordData,
    expectedRevision: number,
    scope: string,
  ) => boolean | void;
};

export function VisitDetail(props: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  if (props.record.module === "legacy_visits") {
    const scope =
      props.sourceSelectionScope ??
      JSON.stringify([
        identity.userId,
        networkId,
        branchId,
        props.record.recordID,
        props.record.branch_id,
        schema.actor,
        schema.permissions,
      ]);
    return (
      <LegacyVisitDetail
        key={scope}
        record={props.record}
        selectionScope={scope}
        onClose={props.onClose}
        onClientOpen={props.onClientOpen}
        onSaved={(record, revision, savedScope) => {
          const accepted = props.onSourceSaved?.(record, revision, savedScope);
          if (accepted !== false) props.onRefresh();
          return accepted;
        }}
      />
    );
  }
  return (
    <ScopedVisitDetail
      key={JSON.stringify([
        identity.userId,
        networkId,
        branchId,
        props.record.recordID,
        schema.actor,
        schema.permissions,
      ])}
      {...props}
    />
  );
}

function ScopedVisitDetail({
  module,
  record: initialRecord,
  onClose,
  onRefresh,
  onClientOpen,
  onReschedule,
}: Props) {
  const { branches, schema, timeZone, networkId, identity, branchId } =
    useWorkspace();
  const { mutate } = useSWRConfig();
  const validInitialScope =
    initialRecord.module === "visits" &&
    initialRecord.network_id === networkId &&
    branches.some((branch) => branch.recordID === initialRecord.branch_id) &&
    (!branchId || initialRecord.branch_id === branchId);
  const currentRecord = useSWR(
    validInitialScope
      ? [
          "visit-workspace-record",
          identity.userId,
          networkId,
          branchId,
          initialRecord.branch_id,
          initialRecord.recordID,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    async () => {
      const fresh = await api<RecordData>(
        `/v1/records/visits/${initialRecord.recordID}?networkId=${networkId}`,
      );
      if (
        fresh.module !== "visits" ||
        fresh.recordID !== initialRecord.recordID ||
        fresh.network_id !== networkId ||
        fresh.branch_id !== initialRecord.branch_id ||
        !Number.isSafeInteger(fresh.revision) ||
        fresh.revision < initialRecord.revision
      )
        throw new Error("Не удалось подтвердить актуальную запись");
      return fresh;
    },
    { keepPreviousData: false },
  );
  const record =
    currentRecord.data && currentRecord.data.revision >= initialRecord.revision
      ? currentRecord.data
      : initialRecord;
  // A confirmed attendance command does not change the booking lines.
  const attendanceRevision = useRef<
    { visitRevision: number; itemsRevision: number } | undefined
  >(undefined);
  const itemsRevision =
    attendanceRevision.current?.visitRevision === record.revision
      ? attendanceRevision.current.itemsRevision
      : record.revision;
  const [edit, setEdit] = useState<"schedule" | "client" | null>(null);
  const [compositionTab, setCompositionTab] = useState<"services" | "retail">(
    "services",
  );
  const [compositionDirty, setCompositionDirty] = useState(false);
  const compositionTabs = {
    value: compositionTab,
    onValueChange: setCompositionTab,
    locked: compositionDirty,
  };
  const [editPending, setEditPending] = useState(false);
  const [focusNote, setFocusNote] = useState(false);
  const [action, setAction] = useState("");
  const [certificate, setCertificate] = useState<"spend" | "refund" | null>(
    null,
  );
  const editSchema = schema.workflows.find(
    (item) => item.code === "WF-05",
  )?.inputSchema;
  const editModes = editSchema?.properties?.mode?.enum ?? [];
  const itemRows = useVisitItems(record, itemsRevision);
  const [client, setClient] = useState("");
  const [clientTab, setClientTab] = useState("overview");
  const [history, setHistory] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const [linkClientId, setLinkClientId] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const branch = branches.find((row) => row.recordID === record.branch_id);
  const zone = String(branch?.timezone ?? timeZone);
  const [financialLocked, setFinancialLocked] = useState(false);
  const [completionLocked, setCompletionLocked] = useState(true);
  const [statusLocked, setStatusLocked] = useState(false);
  const operationLocked = financialLocked || completionLocked || statusLocked;
  const canEdit = Boolean(visitEditWorkflow(schema));
  const canReadClient =
    !schema.permissions.readableModules ||
    schema.permissions.readableModules.includes("clients");
  const commands = (moduleActions.visits ?? [])
    .filter(presentationActionVisibility)
    .filter(
      (code) =>
        schema.permissions.actions.includes(code) &&
        !["WF-06", "WF-05", "WF-08", "WF-09"].includes(code),
    );
  const canChangeStatus = schema.permissions.actions.includes("WF-06");
  const canMoveOrCancel = schema.permissions.actions.includes("WF-05");
  const field = (name: string) => module.fields.find((f) => f.name === name);
  const equipmentField = field("historical_resource_ids");
  const equipmentIds = new Set<string>();
  if (equipmentField && Array.isArray(record.historical_resource_ids)) {
    for (const id of record.historical_resource_ids) {
      if (typeof id === "string") equipmentIds.add(id);
    }
  }
  const mainResource = visitReferenceId(record.resource_id);
  if (mainResource) equipmentIds.add(mainResource);
  const resourceField = equipmentField ?? field("resource_id");
  const value = (name: string) => {
    const definition = field(name);
    return definition ? (
      <RecordValue field={definition} value={record[name]} />
    ) : null;
  };
  const stateId = visitReferenceId(record.state_id);
  const validVisitScope =
    record.module === "visits" &&
    record.network_id === networkId &&
    Boolean(branch) &&
    (!branchId || record.branch_id === branchId);
  const { states, readable } = useVisitStatusCatalog(record);
  const canReadState = readable("lifecycle_states");
  const state = states.data?.records.find(
    (row) => row.recordID === stateId && row.entity_kind === "visit",
  );
  const nonTerminal =
    validVisitScope &&
    Boolean(state) &&
    !states.error &&
    String(state?.is_terminal) !== "true";
  const startsAt =
    typeof record.starts_at === "string" ? Date.parse(record.starts_at) : NaN;
  const endsAt =
    typeof record.ends_at === "string" ? Date.parse(record.ends_at) : NaN;
  const duration = Number(record.duration_minutes);
  const knownDuration =
    Number.isFinite(startsAt) &&
    Number.isFinite(endsAt) &&
    endsAt > startsAt &&
    Number.isSafeInteger(duration) &&
    duration > 0 &&
    duration <= 1440 &&
    duration === (endsAt - startsAt) / 60000;
  const nestedOpen = Boolean(action || certificate);
  const anotherEdit = Boolean(edit) || compositionDirty;
  const closeEdit = () => {
    setEdit(null);
    setLinkClientId("");
    setFocusNote(false);
    setEditPending(false);
  };
  const openMove = () => {
    if (onReschedule) {
      onReschedule(record);
      return;
    }
    setEdit("schedule");
  };
  const complete = () => {
    setRefreshVersion((version) => version + 1);
    onRefresh();
    void mutate((key) => {
      if (
        Array.isArray(key) &&
        [
          "visit-payment-context",
          "visit-items",
          "visit-edit-items",
          "visit-item-package",
        ].includes(key[0]) &&
        key[1] === identity.userId &&
        key[2] === networkId &&
        key[
          ["visit-payment-context", "visit-edit-items"].includes(key[0]) ? 4 : 5
        ] === record.recordID
      )
        return true;
      const path =
        typeof key === "string"
          ? key
          : Array.isArray(key) && typeof key[2] === "string"
            ? key[2]
            : "";
      return (
        path.includes(`networkId=${networkId}`) &&
        (path.startsWith("/v1/records/visits?") ||
          path.startsWith("/v1/records/client_metrics?"))
      );
    });
    void currentRecord.mutate();
  };
  const statusSaved = (fresh: RecordData, attendanceOnly?: boolean) => {
    if (attendanceOnly)
      attendanceRevision.current = {
        visitRevision: fresh.revision,
        itemsRevision,
      };
    void currentRecord.mutate(fresh, { revalidate: false });
    onRefresh();
  };
  const saved = (fresh: RecordData) => {
    void currentRecord.mutate(fresh, { revalidate: false });
    complete();
  };
  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !nestedOpen && !editPending) onClose();
        }}
      >
        <DialogContent
          scrollMode="custom"
          aria-describedby={undefined}
          showCloseButton={!editPending}
          className="flex h-[calc(100dvh-1rem)] max-h-[960px] w-[96vw] max-w-[1440px] flex-col gap-0 overflow-hidden p-0 sm:h-[92dvh] sm:max-w-[1440px]"
          onEscapeKeyDown={(event) => {
            if (client) {
              event.preventDefault();
              setClient("");
            } else if (nestedOpen || editPending) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (nestedOpen || editPending) event.preventDefault();
          }}
        >
          <DialogTitle className="sr-only">
            {client ? "Данные клиента" : "Запись"}
          </DialogTitle>
          {client ? (
            <div
              key="client"
              className="min-h-0 min-w-0 flex-1 overflow-hidden p-3 pb-[max(1rem,env(safe-area-inset-bottom))] animate-in slide-in-from-right-8 duration-200 motion-reduce:animate-none sm:p-5"
            >
              <ClientWorkspaceContent
                clientId={client}
                initialTab={clientTab}
                onBack={() => setClient("")}
                onUpdated={complete}
              />
            </div>
          ) : (
            <div
              key="visit"
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden animate-in slide-in-from-left-8 duration-200 motion-reduce:animate-none"
            >
              {currentRecord.error ? (
                <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-5 py-3">
                  <p role="alert" className="text-sm text-destructive">
                    {currentRecord.error.message}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void currentRecord.mutate()}
                  >
                    Обновить запись
                  </Button>
                </div>
              ) : null}
              <div className="grid min-h-0 min-w-0 flex-1 auto-rows-max gap-4 overflow-y-auto overscroll-contain bg-muted/30 p-4 pt-10 sm:px-6 lg:grid-cols-[minmax(220px,0.72fr)_minmax(0,1.7fr)_minmax(280px,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
                <aside
                  className="flex min-h-0 min-w-0 flex-col gap-5 rounded-xl bg-muted/60 p-4 lg:overflow-y-auto"
                  aria-label="Время, сотрудник и комментарий"
                >
                  {edit === "schedule" ? (
                    <section
                      aria-label="Время записи"
                      className="flex min-w-0 flex-col gap-3"
                    >
                      <VisitEditor
                        section="schedule"
                        record={record}
                        focusField={focusNote ? "note" : "startsAt"}
                        onClose={closeEdit}
                        onSaved={saved}
                        onPending={setEditPending}
                      />
                    </section>
                  ) : (
                    <>
                      <section
                        className="flex min-w-0 flex-col gap-3"
                        aria-label="Время записи"
                      >
                        <div className="flex items-center gap-3">
                          <UserRound
                            aria-hidden="true"
                            className="size-4 shrink-0"
                          />
                          <div className="min-w-0">
                            <p className="font-medium wrap-anywhere">
                              {visitReferenceId(record.employee_id)
                                ? value("employee_id")
                                : visitPersonLabel(record, "employee")}
                            </p>
                            <p className="text-sm text-muted-foreground wrap-anywhere">
                              {recordLabel(branch)}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-start gap-3">
                          <CalendarClock
                            aria-hidden="true"
                            className="mt-1 size-4 shrink-0"
                          />
                          <div className="text-sm tabular-nums">
                            <p>{dateLabel(record.starts_at, zone, true)}</p>
                            {record.ends_at ? (
                              <p className="text-muted-foreground">
                                {dateLabel(record.ends_at, zone, true)}
                                {record.duration_minutes == null
                                  ? ""
                                  : ` · ${record.duration_minutes} мин`}
                              </p>
                            ) : null}
                          </div>
                        </div>
                        {validVisitScope &&
                        readable("resources") &&
                        resourceField &&
                        equipmentIds.size ? (
                          <dl className="min-w-0 text-sm">
                            <dt className="font-medium">Аппараты</dt>
                            <dd className="wrap-anywhere">
                              <RecordLabels
                                records={[{ ...record, [resourceField.name]: [...equipmentIds] }]}
                                fields={[resourceField]}
                              >
                                <RecordValue field={resourceField} value={[...equipmentIds]} />
                              </RecordLabels>
                            </dd>
                          </dl>
                        ) : null}
                        {(canMoveOrCancel && nonTerminal) || canEdit ? (
                          <div className="flex items-center gap-2">
                            {canMoveOrCancel && nonTerminal ? (
                              <Button
                                variant="outline"
                                className="min-w-0 flex-1 whitespace-normal"
                                onClick={openMove}
                                disabled={
                                  !knownDuration ||
                                  operationLocked ||
                                  anotherEdit
                                }
                              >
                                <CalendarClock
                                  aria-hidden="true"
                                  data-icon="inline-start"
                                />{" "}
                                Перенести запись
                              </Button>
                            ) : null}
                            {canEdit ? (
                              <Button
                                variant="outline"
                                size="icon-sm"
                                aria-label="Изменить данные записи"
                                title="Изменить данные записи"
                                disabled={operationLocked || anotherEdit}
                                onClick={() => setEdit("schedule")}
                              >
                                <Pencil aria-hidden="true" />
                              </Button>
                            ) : null}
                          </div>
                        ) : null}
                      </section>
                      <VisitComment
                        disabled={operationLocked || anotherEdit}
                        record={record}
                        onSaved={saved}
                        onEditOpen={() => {
                          setFocusNote(true);
                          setEdit("schedule");
                        }}
                      />
                    </>
                  )}
                  <div
                    className="flex min-w-0 flex-col gap-2"
                    aria-label="Действия с записью"
                  >
                    {canMoveOrCancel &&
                    schema.workflows.some(
                      (workflow) => workflow.code === "WF-05",
                    ) &&
                    validVisitScope &&
                    visitReferenceId(record.booking_policy_id) ? (
                      <VisitCancellation
                        record={record}
                        disabled={operationLocked || anotherEdit}
                        nonTerminal={nonTerminal}
                        onSuccess={complete}
                      />
                    ) : null}
                    {canMoveOrCancel && nonTerminal && !knownDuration ? (
                      <p className="text-sm text-muted-foreground">
                        Для переноса укажите время окончания
                      </p>
                    ) : null}
                    {canMoveOrCancel &&
                    canReadState &&
                    stateId &&
                    validVisitScope &&
                    !states.data &&
                    !states.error ? (
                      <p
                        role="status"
                        className="text-sm text-muted-foreground"
                      >
                        Загружаем статус…
                      </p>
                    ) : null}
                    {states.error && canMoveOrCancel ? (
                      <Button
                        variant="outline"
                        onClick={() => void states.mutate()}
                      >
                        Повторить загрузку статуса
                      </Button>
                    ) : null}
                    <Button
                      ref={historyButton}
                      type="button"
                      variant="outline"
                      aria-pressed={history}
                      onClick={() => setHistory(true)}
                    >
                      <History aria-hidden="true" data-icon="inline-start" />
                      История изменений
                    </Button>
                    {commands.map((code) => (
                      <Button
                        key={code}
                        variant="outline"
                        disabled={anotherEdit}
                        onClick={() => setAction(code)}
                      >
                        {actionLabels[code]}
                      </Button>
                    ))}
                  </div>
                </aside>
                <section
                  className="min-h-0 min-w-0 rounded-xl border bg-card p-4 lg:overflow-y-auto"
                  aria-label="Состав и оплата записи"
                >
                  {history ? (
                    <div className="flex flex-col gap-5">
                      <div className="flex items-center justify-between gap-3">
                        <h2 className="text-lg font-semibold">
                          История изменений
                        </h2>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            setHistory(false);
                            historyButton.current?.focus();
                          }}
                        >
                          Закрыть
                        </Button>
                      </div>
                      <VisitHistory record={record} showTitle={false} />
                    </div>
                  ) : null}
                  <div
                    hidden={history}
                    className={
                      history ? "hidden" : "flex min-w-0 flex-col gap-5"
                    }
                  >
                    <VisitStatusActions
                      record={record}
                      canChangeStatus={
                        canChangeStatus && !operationLocked && !anotherEdit
                      }
                      onSaved={statusSaved}
                      onOperationLock={setStatusLocked}
                    />
                    {compositionTab === "services" && canEdit ? (
                      <VisitEditor
                        section="services"
                        itemsRevision={itemsRevision}
                        disabled={operationLocked || Boolean(edit)}
                        onDirtyChange={setCompositionDirty}
                        onReload={() => void currentRecord.mutate()}
                        record={record}
                        onClose={closeEdit}
                        onSaved={saved}
                        onPending={setEditPending}
                        renderComposition={(
                          selection,
                          catalog,
                          total,
                        ) => (
                          <>
                            {selection}
                            {itemRows.data?.some(
                              (row) => row.retail_item_id,
                            ) ? (
                              <VisitItems
                                record={record}
                                group="retail"
                                itemsRevision={itemsRevision}
                                presentation="cards"
                                heading="Выбранные товары"
                              />
                            ) : null}
                            <VisitTotal total={total} />
                            <VisitCompositionTabs
                              {...compositionTabs}
                              services={catalog}
                              retail={null}
                            />
                          </>
                        )}
                      />
                    ) : compositionTab === "retail" &&
                      editSchema &&
                      editModes.includes("edit_retail") ? (
                      <VisitInlineRetail
                        record={record}
                        itemsRevision={itemsRevision}
                        schema={editSchema}
                        onClose={closeEdit}
                        onPending={setEditPending}
                        onSaved={(fresh) => {
                          saved(fresh);
                          closeEdit();
                        }}
                        tabs={compositionTabs}
                        disabled={
                          operationLocked || Boolean(edit) || !nonTerminal
                        }
                        onDirtyChange={setCompositionDirty}
                      />
                    ) : (
                      <>
                        <VisitItems
                          record={record}
                          presentation="cards"
                          heading="Состав записи"
                          itemsRevision={itemsRevision}
                          showTotal
                        />
                        <VisitCompositionTabs
                          {...compositionTabs}
                          services={null}
                          retail={null}
                        />
                      </>
                    )}
                    <section aria-label="Оказание услуг">
                      <VisitServiceCompletion
                        record={record}
                        disabled={
                          financialLocked ||
                          statusLocked ||
                          Boolean(anotherEdit || action || certificate)
                        }
                        onSaved={saved}
                        onOperationLock={setCompletionLocked}
                      />
                    </section>
                    <section
                      className="flex min-w-0 flex-col gap-3"
                      aria-label="Оплата записи"
                    >
                      {field("payment_state") ? (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="font-semibold">Оплата</h3>
                          <VisitPaymentState
                            record={record}
                            monetaryState={
                              unknownVisitPaymentLabel(record.payment_state) ??
                              value("payment_state")
                            }
                          />
                        </div>
                      ) : null}
                      <VisitPayment
                        record={record}
                        onSuccess={complete}
                        onOperationLock={setFinancialLocked}
                        disabled={
                          completionLocked || statusLocked || anotherEdit
                        }
                      />
                      {validVisitScope && visitReferenceId(record.client_id) ? (
                        <div className="flex flex-wrap gap-2">
                          {schema.permissions.actions.includes("WF-09") ? (
                            <Button
                              variant="outline"
                              disabled={operationLocked || anotherEdit}
                              onClick={() => setCertificate("spend")}
                            >
                              Оплата сертификатом
                            </Button>
                          ) : null}
                          {schema.permissions.actions.includes("WF-11") ? (
                            <Button
                              variant="outline"
                              disabled={operationLocked || anotherEdit}
                              onClick={() => setCertificate("refund")}
                            >
                              Вернуть оплату
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </section>
                    {Array.isArray(record.category_ids) &&
                    record.category_ids.length ? (
                      <section className="flex flex-col gap-2">
                        <h3 className="font-semibold">Категории</h3>
                        <VisitCategoryNames record={record} />
                      </section>
                    ) : null}
                    {record.cancel_reason ? (
                      <section className="flex flex-col gap-2">
                        <h3 className="font-semibold">Причина отмены</h3>
                        <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                          {String(record.cancel_reason)}
                        </p>
                      </section>
                    ) : null}
                    {record.lead_id ? (
                      <section className="flex flex-col gap-2">
                        <h3 className="font-semibold">Сделка</h3>
                        <VisitLeadLink leadId={record.lead_id} />
                      </section>
                    ) : null}
                  </div>
                </section>
                <aside
                  className="flex min-h-0 min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 lg:overflow-y-auto"
                  aria-label="Клиент и продукты"
                >
                  {edit === "client" &&
                  canReadClient &&
                  validVisitScope &&
                  editSchema ? (
                    <VisitInlineClient
                      record={record}
                      schema={editSchema}
                      initialClientId={linkClientId || undefined}
                      onClose={closeEdit}
                      onPending={setEditPending}
                      onSaved={(fresh) => {
                        saved(fresh);
                        closeEdit();
                      }}
                    />
                  ) : (
                    <>
                      <VisitClientSummary
                        record={record}
                        refreshVersion={refreshVersion}
                        onClientOpen={
                          canReadClient
                            ? (id) => {
                                setClientTab("overview");
                                setClient(id);
                              }
                            : undefined
                        }
                        changeClientDisabled={operationLocked || anotherEdit}
                        onChangeClient={
                          canMoveOrCancel &&
                          editModes.includes("change_client") &&
                          canReadClient &&
                          validVisitScope
                            ? () => setEdit("client")
                            : undefined
                        }
                        onClientHistory={
                          canReadClient
                            ? (id) => {
                                setClientTab("visits");
                                setClient(id);
                              }
                            : undefined
                        }
                        onClientLink={
                          canEdit &&
                          editModes.includes("change_client") &&
                          !anotherEdit
                            ? (id) => {
                                setLinkClientId(id);
                                setEdit("client");
                              }
                            : undefined
                        }
                      />
                      <VisitPackages
                        record={record}
                        refreshVersion={refreshVersion}
                      />
                      <VisitCertificates
                        record={record}
                        refreshVersion={refreshVersion}
                      />
                    </>
                  )}
                </aside>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      {certificate ? (
        <VisitCertificateDialog
          record={record}
          mode={certificate}
          onClose={() => setCertificate(null)}
          onRefreshVisit={complete}
          onSuccess={() => {
            setCertificate(null);
            complete();
          }}
        />
      ) : null}
      {action ? (
        <CommandDialog
          code={action}
          open
          initial={{
            ...contextualRequest("visits", record),
          }}
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          onSuccess={() => {
            setAction("");
            complete();
          }}
        />
      ) : null}
    </>
  );
}
