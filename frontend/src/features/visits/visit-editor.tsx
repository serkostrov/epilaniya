"use client";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Temporal } from "@js-temporal/polyfill";
import useSWR from "swr";
import { api } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import {
  recordLabel,
  money,
  decimalToMinor,
  minorToDecimal,
} from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import {
  loadAssignments,
  assignedEmployees,
} from "@/features/work-intervals/model";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { BookingTimeFields } from "@/features/commands/booking-form-fields";
import { BookingServicePicker } from "@/features/commands/booking-service-picker";
import {
  useBookingCatalog,
  useBookingDuration,
} from "@/features/commands/use-booking-duration";
import { bookingDurationMinutes, bookingQuantityUnits } from "@/features/commands/booking-duration-model";
import type { Draft } from "@/features/commands/schema-model";
import {
  loadEditVisitItems,
  loadVisitItemEditEligibility,
  sameVisitEditItems,
  visitEditItems,
} from "./edit-items-model";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  buildVisitEditRequest,
  canEditVisitCategories,
  canEditVisitLead,
  changeVisitEditDraft,
  editRequestDraft,
  needsSourceVisitCorrection,
  visitEditDraft,
  visitEditWorkflow,
  type VisitEditDraft,
} from "./edit-model";
import { VisitItems } from "./visit-items";
import { draftServiceTotal, sumVisitAmounts } from "./visit-composition-price";
import { VisitEditSession } from "./edit-session";
import { VisitCategoriesField } from "./visit-categories";
import { visitCategoryIds } from "./category-model";
import { VisitLeadField, VisitLeadLink } from "./visit-lead";

type Props = {
  record: RecordData;
  focusField?: "note" | "startsAt";
  section: "schedule" | "services";
  disabled?: boolean;
  itemsRevision?: number;
  onDirtyChange?: (dirty: boolean) => void;
  renderComposition?: (
    selection: ReactNode,
    catalog: ReactNode,
    total: string | undefined,
  ) => ReactNode;
  onPending?: (pending: boolean) => void;
  onReload?: () => void;
  onClose: () => void;
  onSaved: (record: RecordData) => void;
};
export function VisitEditor(props: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const workflow = visitEditWorkflow(schema);
  if (!workflow) return null;
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    props.record.branch_id,
    props.record.recordID,
    props.section,
    schema.actor,
    schema.permissions,
    workflow.inputSchema,
  ]);
  return props.section === "services" ? (
    <VisitEditForm
      key={scope}
      {...props}
      onReload={props.onReload ?? props.onClose}
    />
  ) : (
    <ScopedVisitEditor key={scope} {...props} />
  );
}
function ScopedVisitEditor({
  record,
  onClose,
  onSaved,
  focusField,
  section,
  renderComposition,
  onPending,
}: Props) {
  const { networkId, branches } = useWorkspace();
  const [reload, setReload] = useState(0),
    [loaded, setLoaded] = useState<RecordData>(),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setLoaded(undefined);
    setError("");
    void api<RecordData>(
      `/v1/records/visits/${record.recordID}?networkId=${networkId}`,
    )
      .then((fresh) => {
        if (
          fresh.module !== "visits" ||
          fresh.recordID !== record.recordID ||
          fresh.network_id !== networkId ||
          fresh.branch_id !== record.branch_id ||
          !branches.some((branch) => branch.recordID === fresh.branch_id)
        )
          throw new Error("Принадлежность записи изменилась. Обновите журнал.");
        if (active) setLoaded(fresh);
      })
      .catch((failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "Не удалось загрузить запись",
          );
      });
    return () => {
      active = false;
    };
  }, [record.recordID, record.branch_id, networkId, branches, reload]);
  if (error)
    return (
      <ErrorState
        error={error}
        onRetry={() => setReload((value) => value + 1)}
      />
    );
  if (!loaded) return <LoadingState />;
  return (
    <VisitEditForm
      key={reload}
      record={loaded}
      focusField={focusField}
      section={section}
      renderComposition={renderComposition}
      onClose={onClose}
      onSaved={onSaved}
      onPending={onPending}
      onReload={() => setReload((value) => value + 1)}
    />
  );
}
function VisitEditForm({
  record,
  onClose,
  onSaved,
  onPending,
  onReload,
  focusField,
  section,
  renderComposition,
  disabled: externalDisabled,
  itemsRevision = record.revision,
  onDirtyChange,
}: Props & { onReload: () => void }) {
  const { identity, networkId, branches, schema } = useWorkspace(),
    id = useId();
  const branch = branches.find((item) => item.recordID === record.branch_id),
    branchId = branch?.recordID ?? "",
    zone = String(branch?.timezone ?? "UTC"),
    workflow = visitEditWorkflow(schema);
  const readable = (module: string) =>
    schema.modules.some((item) => item.handle === module) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(module));
  const canCheckFinancialFacts = [
    "visit_items",
    "sales",
    "service_deliveries",
    "money_movements",
  ].every(readable);
  const itemState = useSWR(
    readable("visit_items")
      ? [
          "visit-edit-items",
          identity.userId,
          networkId,
          branchId,
          record.recordID,
          itemsRevision,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () =>
      canCheckFinancialFacts
        ? loadVisitItemEditEligibility(record)
        : loadEditVisitItems(networkId, record.recordID).then((items) => ({
            items,
            canEdit: false,
            reason: "Нет доступа к проверке продаж, оплат и оказанных услуг",
          })),
    {
      keepPreviousData: section === "services",
      revalidateIfStale: true,
      revalidateOnFocus: false,
    },
  );
  const itemData = itemState.data;
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    record,
    items: itemData?.items,
  };
  const [draft, setDraft] = useState<VisitEditDraft>(() =>
    visitEditDraft(record, zone),
  );
  const [session, setSession] = useState<VisitEditSession>(),
    [pending, setPending] = useState(false),
    [unknown, setUnknown] = useState(false),
    [conflict, setConflict] = useState(false),
    [error, setError] = useState(""),
    [storageError, setStorageError] = useState(""),
    [errors, setErrors] = useState<Record<string, string>>({});
  const [draftRevision, setDraftRevision] = useState<number>();
  const dirty = draftRevision !== undefined || pending || unknown;
  const stale =
    draftRevision !== undefined && draftRevision !== record.revision;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const initializedItems = useRef(false);
  useEffect(() => {
    if (section !== "schedule" || !itemData || initializedItems.current) return;
    initializedItems.current = true;
    setDraft((old) =>
      old.items ? old : { ...old, items: visitEditItems(itemData.items) },
    );
  }, [itemData, section]);
  useEffect(() => {
    if (
      section === "services" &&
      draftRevision === undefined &&
      !unknown &&
      !pending
    )
      setDraft(visitEditDraft(record, zone));
  }, [record, section, zone, draftRevision, unknown, pending]);
  const active = useRef(false);
  const focused = useRef(false);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    active.current = true;
    let current: VisitEditSession | undefined;
    try {
      if (workflow && branch) {
        current = new VisitEditSession(
          context,
          workflow.inputSchema,
          sessionStorage,
        );
        if (
          current.intent?.state === "unknown" &&
          Object.hasOwn(
            current.intent.request.patch as object,
            "categoryIds",
          ) &&
          !canEditVisitCategories(schema)
        ) {
          current.stop();
          throw new Error(
            "Для повторения сохранённого запроса нужен доступ к категориям записи",
          );
        }
        setSession(current);
        if (
          current.intent?.state === "unknown" &&
          Object.hasOwn(current.intent.request.patch as object, "leadId") &&
          !canEditVisitLead(schema)
        ) {
          current.stop();
          throw new Error(
            "Для повторения сохранённого запроса нужен доступ к сделкам",
          );
        }
        if (current.intent?.state === "unknown") {
          setDraft(editRequestDraft(current.intent.request, record, zone));
          setUnknown(true);
        }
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
    // Parent remounts for user, network, branch, visit, permissions, contract and reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.revision]);
  const sourceCorrection = needsSourceVisitCorrection(record);
  const assignments = useSWR(
    branchId
      ? [
          "visit-edit-assignments",
          identity.userId,
          networkId,
          branchId,
          sourceCorrection,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () =>
      loadAssignments(networkId, branchId, undefined, {
        includeInactive: sourceCorrection,
      }),
  );
  let employeeIds: string[] = [];
  if (sourceCorrection) {
    employeeIds = [
      ...new Set(
        (assignments.data ?? []).flatMap((row) =>
          typeof row.employee_id === "string" ? [row.employee_id] : [],
        ),
      ),
    ];
  } else if (draft.endsAt)
    employeeIds = assignedEmployees(
      assignments.data ?? [],
      branchId,
      draft.startsAt,
      draft.endsAt,
      zone,
    );
  else {
    try {
      const day = Temporal.PlainDateTime.from(draft.startsAt)
        .toPlainDate()
        .toString();
      employeeIds = [
        ...new Set(
          (assignments.data ?? [])
            .filter(
              (row) =>
                row.branch_id === branchId &&
                (row.active === true || row.active === "true") &&
                String(row.valid_from) <= day &&
                (!row.valid_to || String(row.valid_to) >= day),
            )
            .flatMap((row) =>
              typeof row.employee_id === "string" ? [row.employee_id] : [],
            ),
        ),
      ];
    } catch {
      /* Incomplete local time leaves employee choices empty. */
    }
  }
  const blocked =
    externalDisabled ||
    pending ||
    unknown ||
    conflict ||
    Boolean(storageError) ||
    !session ||
    !workflow ||
    !branch;
  const catalog = useBookingCatalog(branchId, draft.employeeId);
  const selectedItems =
    draft.items ?? (itemData ? visitEditItems(itemData.items) : []);
  const duration = useBookingDuration({
    scopeKey: catalog.scope,
    startsAt: draft.startsAt,
    endsAt: draft.endsAt,
    items: selectedItems,
    services: catalog.catalog?.services,
    baselineItems: itemData?.items,
    timeZone: zone,
    disabled:
      blocked ||
      !itemData ||
      (section === "schedule" && !initializedItems.current),
    initialAuto: false,
    onEndChange: (endsAt) =>
      setDraft((old) => (old.endsAt === endsAt ? old : { ...old, endsAt })),
  });
  const serviceBlocked =
    blocked ||
    !itemData?.canEdit ||
    Boolean(itemState.error) ||
    itemState.isValidating ||
    !workflow?.inputSchema.properties?.items ||
    catalog.loading ||
    Boolean(catalog.error || catalog.notice);
  const changeItems = (items: Draft[]) => {
    if (serviceBlocked || stale) return;
    setDraftRevision(draftRevision ?? record.revision);
    setDraft((old) => ({ ...old, items }));
    setErrors({});
    setError("");
  };
  useEffect(() => {
    if (!focusField || blocked || focused.current) return;
    const input =
      focusField === "note"
        ? noteInput.current
        : document.getElementById(`${id}-startsAt`);
    if (input) {
      input.focus();
      focused.current = true;
    }
  }, [focusField, blocked, id]);
  const change = (name: keyof VisitEditDraft, value: string) => {
    setDraft((old) => changeVisitEditDraft(old, record, name, value));
    setErrors({});
    setError("");
  };
  async function submit() {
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
      if (externalDisabled || stale) {
        setError("Запись изменилась. Отмените правки и повторите.");
        return;
      }
      const built = buildVisitEditRequest(
        {
          ...draft,
          endsAt: duration.endsAt,
          ...(section === "schedule" ? { items: undefined } : {}),
        },
        context,
        zone,
        workflow.inputSchema,
      );
      if (
        draft.employeeId &&
        draft.employeeId !== (record.employee_id ?? "") &&
        (assignments.error ||
          !assignments.data ||
          !employeeIds.includes(draft.employeeId))
      )
        built.errors.employeeId = "Выберите сотрудника с назначением в филиале";
      if (section === "services" && draft.items && !itemData)
        built.errors.items = "Дождитесь проверки услуг записи";
      if (
        section === "services" &&
        draft.items &&
        itemData &&
        !sameVisitEditItems(draft.items, itemData.items) &&
        serviceBlocked
      )
        built.errors.items = itemState.error
          ? "Не удалось проверить услуги записи"
          : itemData.reason;
      setErrors(built.errors);
      if (Object.keys(built.errors).length) return;
      request = built.request;
    }
    setPending(true);
    onPending?.(true);
    setError("");
    const result = await session.submit(request);
    if (!active.current) return;
    setPending(false);
    onPending?.(false);
    if ("ignored" in result) {
      setError("Не удалось подтвердить сохранение. Обновите запись.");
      return;
    }
    setUnknown(session.intent?.state === "unknown");
    if ("record" in result) {
      if (section === "services") {
        setDraft(visitEditDraft(result.record, zone));
        setDraftRevision(undefined);
      }
      onSaved(result.record);
      onClose();
    } else {
      setError(result.error);
      setConflict(result.conflict);
    }
  }
  const fieldError = (name: string) =>
    errors[name] ? <FieldError>{errors[name]}</FieldError> : null;
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="min-w-0">
        <div className="flex flex-col gap-5">
          {error || storageError || errors.form ? (
            <Alert variant="destructive">
              <AlertDescription>
                {storageError || error || errors.form}
              </AlertDescription>
            </Alert>
          ) : null}
          {unknown && !pending ? (
            <Alert>
              <AlertDescription>
                Итог предыдущего запроса неизвестен. Повторите его без
                изменений.
              </AlertDescription>
            </Alert>
          ) : null}
          {section === "schedule" ? (
            <>
              <Field>
                <FieldLabel htmlFor={`${id}-branch`}>Филиал</FieldLabel>
                <Input
                  id={`${id}-branch`}
                  value={recordLabel(branch)}
                  readOnly
                />
              </Field>
              <FieldGroup>
                <Field data-invalid={Boolean(errors.employeeId)}>
                  <FieldLabel htmlFor={`${id}-employeeId`}>
                    Сотрудник *
                  </FieldLabel>
                  <ReferencePicker
                    id={`${id}-employeeId`}
                    module="employees"
                    label="Сотрудник"
                    value={draft.employeeId}
                    onChange={(value) => change("employeeId", value)}
                    disabled={
                      blocked || !assignments.data || Boolean(assignments.error)
                    }
                    invalid={Boolean(errors.employeeId)}
                    allowedRecordIds={[
                      ...new Set([
                        ...employeeIds,
                        ...(record.employee_id
                          ? [String(record.employee_id)]
                          : []),
                      ]),
                    ]}
                  />
                  {fieldError("employeeId")}
                </Field>
                {assignments.error ? (
                  <FieldError>
                    Не удалось загрузить сотрудников.{" "}
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => void assignments.mutate()}
                    >
                      Повторить
                    </Button>
                  </FieldError>
                ) : null}
                <BookingTimeFields
                  id={id}
                  startsAt={draft.startsAt}
                  endsAt={duration.endsAt}
                  timeZone={zone}
                  disabled={blocked}
                  endReadOnly={
                    !schema.actor.superuser &&
                    !schema.permissions.operations?.includes("manual_duration")
                  }
                  onStartChange={(value) => change("startsAt", value)}
                  onEndChange={duration.changeEnd}
                  errors={errors}
                />
                <Field>
                  <FieldLabel htmlFor={`${id}-note`}>
                    Комментарий к записи
                  </FieldLabel>
                  <Textarea
                    id={`${id}-note`}
                    ref={noteInput}
                    value={draft.note}
                    disabled={blocked}
                    onChange={(event) => change("note", event.target.value)}
                  />
                </Field>
                {record.lead_id ? (
                  <Field>
                    <FieldLabel>Сделка</FieldLabel>
                    <VisitLeadLink leadId={record.lead_id} />
                  </Field>
                ) : canEditVisitLead(schema) ? (
                  <>
                    <VisitLeadField
                      branchId={branchId}
                      clientId={draft.clientId}
                      value={draft.leadId}
                      disabled={blocked}
                      invalid={Boolean(errors.leadId)}
                      onChange={(value) => change("leadId", value)}
                    />
                    {fieldError("leadId")}
                  </>
                ) : null}
                {canEditVisitCategories(schema) ? (
                  <>
                    <VisitCategoriesField
                      branchId={branchId}
                      value={draft.categoryIds}
                      existing={visitCategoryIds(record.category_ids)}
                      disabled={blocked}
                      invalid={Boolean(errors.categoryIds)}
                      onChange={(categoryIds) => {
                        setDraft((old) => ({ ...old, categoryIds }));
                        setErrors({});
                        setError("");
                      }}
                    />
                    {fieldError("categoryIds")}
                  </>
                ) : null}
                {sourceCorrection ? (
                  <Field data-invalid={Boolean(errors.stateId)}>
                    <FieldLabel htmlFor={`${id}-state`}>Состояние</FieldLabel>
                    <ReferencePicker
                      id={`${id}-state`}
                      module="lifecycle_states"
                      label="Состояние"
                      value={draft.stateId}
                      filters={{
                        "filter.entity_kind": "visit",
                        "filter.active": "true",
                      }}
                      disabled={blocked}
                      invalid={Boolean(errors.stateId)}
                      onChange={(value) => change("stateId", value)}
                    />
                    {fieldError("stateId")}
                  </Field>
                ) : null}
              </FieldGroup>
            </>
          ) : (
            <>
              {!itemData ? (
                (() => {
                  const content = !readable("visit_items") ? (
                    <VisitItems record={record} presentation="cards" />
                  ) : itemState.error ? (
                    <ErrorState
                      error={itemState.error}
                      onRetry={() => void itemState.mutate()}
                    />
                  ) : (
                    <LoadingState />
                  );
                  return renderComposition
                    ? renderComposition(null, content, undefined)
                    : content;
                })()
              ) : (
                <BookingServicePicker
                  items={selectedItems}
                  renderSections={
                    renderComposition
                      ? (selection, choices) =>
                          renderComposition(
                            selection,
                            choices,
                            sumVisitAmounts([
                              draftServiceTotal(
                                selectedItems,
                                itemData.items,
                                catalog.catalog?.services,
                              ),
                              ...itemData.items
                                .filter((item) => item.retail_item_id)
                                .map((item) =>
                                  bookingQuantityUnits(item.quantity ?? "")
                                    ? item.final_amount_minor
                                    : undefined,
                                ),
                            ]),
                          )
                      : undefined
                  }
                  branchId={branchId}
                  employeeId={draft.employeeId}
                  onChange={changeItems}
                  disabled={serviceBlocked}
                  disabledReason={
                    itemData.canEdit ? undefined : itemData.reason
                  }
                  error={
                    errors.items ||
                    (itemState.error
                      ? "Не удалось обновить услуги записи"
                      : undefined)
                  }
                  maxItems={50}
                  selectedTerms={(item, service) => {
                    const previous = itemData!.items.find(
                      (row) =>
                        row.recordID === item.visitItemId &&
                        row.service_id === item.serviceId,
                    );
                    const minutes = bookingDurationMinutes(
                      [item],
                      catalog.catalog?.services,
                      itemData!.items,
                    );
                    return (
                      <span className="text-sm text-muted-foreground">
                        {money(
                          previous?.base_unit_price_minor ??
                            service?.priceMinor,
                        )}
                        {minutes ? ` · ${minutes} мин` : ""}
                      </span>
                    );
                  }}
                  renderItem={(item, index, service) => {
                    const update = (name: string, value: unknown) =>
                      changeItems(
                        selectedItems.map((row, position) =>
                          position === index ? { ...row, [name]: value } : row,
                        ),
                      );
                    const saved = itemData.items.find(
                      (line) =>
                        line.recordID === item.visitItemId &&
                        line.service_id === item.serviceId,
                    );
                    const total = draftServiceTotal(
                      [item],
                      itemData.items,
                      catalog.catalog?.services,
                    );
                    return (
                      <>
                        <FieldGroup className="flex flex-row flex-wrap items-start gap-3">
                          <Field className="w-24 min-w-0">
                            <FieldLabel htmlFor={`${id}-quantity-${index}`}>
                              Количество *
                            </FieldLabel>
                            <Input
                              id={`${id}-quantity-${index}`}
                              inputMode="decimal"
                              value={String(item.quantity ?? "1")}
                              disabled={serviceBlocked}
                              onChange={(event) =>
                                update(
                                  "quantity",
                                  event.target.value.replace(",", "."),
                                )
                              }
                            />
                          </Field>
                          <Field className="w-32 min-w-0">
                            <FieldLabel htmlFor={`${id}-price-${index}`}>
                              Цена
                            </FieldLabel>
                            <Input
                              id={`${id}-price-${index}`}
                              readOnly
                              value={money(
                                saved?.base_unit_price_minor ??
                                  service?.priceMinor,
                              )}
                            />
                          </Field>
                          {workflow?.inputSchema.properties?.items?.items
                            ?.properties?.discountBps ? (
                            <Field className="w-28 min-w-0">
                              <FieldLabel htmlFor={`${id}-discount-${index}`}>
                                Скидка, %
                              </FieldLabel>
                              <Input
                                id={`${id}-discount-${index}`}
                                type="number"
                                min={0}
                                max={100}
                                step="0.01"
                                value={
                                  item.discountBps == null
                                    ? ""
                                    : minorToDecimal(String(item.discountBps))
                                }
                                disabled={serviceBlocked}
                                onChange={(event) => {
                                  try {
                                    update(
                                      "discountBps",
                                      event.target.value
                                        ? decimalToMinor(event.target.value)
                                        : undefined,
                                    );
                                  } catch {
                                    setErrors({ items: "Проверьте скидку" });
                                  }
                                }}
                              />
                            </Field>
                          ) : null}
                          <Field className="w-32 min-w-0">
                            <FieldLabel htmlFor={`${id}-total-${index}`}>
                              Итого
                            </FieldLabel>
                            <Input
                              id={`${id}-total-${index}`}
                              readOnly
                              value={money(total)}
                            />
                          </Field>
                        </FieldGroup>
                        {service?.requiresResource || item.resourceId ? (
                          <Field>
                            <FieldLabel htmlFor={`${id}-resource-${index}`}>
                              Ресурс{service?.requiresResource ? " *" : ""}
                            </FieldLabel>
                            <ReferencePicker
                              id={`${id}-resource-${index}`}
                              module="resources"
                              label="Ресурс"
                              value={String(item.resourceId ?? "")}
                              filters={{
                                "filter.branch_id": branchId,
                                "filter.active": "true",
                              }}
                              disabled={serviceBlocked}
                              onChange={(value) => update("resourceId", value)}
                            />
                          </Field>
                        ) : null}
                      </>
                    );
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
      {section === "schedule" || dirty ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={pending || unknown}
            onClick={() => {
              if (section === "services") {
                setDraft(visitEditDraft(record, zone));
                setDraftRevision(undefined);
                setErrors({});
                setError("");
                setConflict(false);
              }
              onClose();
            }}
          >
            Отмена
          </Button>
          {conflict && !unknown ? (
            <Button
              type="button"
              onClick={() => {
                if (section === "services") {
                  setConflict(false);
                  setError("");
                  setDraftRevision(undefined);
                  setDraft(visitEditDraft(record, zone));
                  void itemState.mutate();
                }
                onReload();
              }}
            >
              Загрузить актуальную запись
            </Button>
          ) : (
            <Button
              type="submit"
              disabled={pending || !session || Boolean(storageError)}
            >
              {pending
                ? "Сохраняем…"
                : unknown
                  ? "Повторить запрос"
                  : "Сохранить"}
            </Button>
          )}
        </div>
      ) : null}
    </form>
  );
}
