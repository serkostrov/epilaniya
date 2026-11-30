"use client";
import dynamic from "next/dynamic";
import { VisitCompositionTabs } from "@/features/visits/visit-composition-tabs";
import {
  retailDraftTotal, useVisitRetailCatalog, VisitRetailPicker, VisitSelectedRetail,
} from "@/features/visits/visit-retail-selection";
import { VisitStatusButtons } from "@/features/visits/visit-status-buttons";
import { visitAttendanceChoices } from "@/features/visits/visit-status";
import { useId, useLayoutEffect, useState, type ComponentType, type ReactNode } from "react";
import useSWR from "swr";
import { Plus, Trash2 } from "lucide-react";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { money, recordLabel } from "@/lib/format";
import { VisitBonusFields } from "@/features/finance/visit-payment-bonus";
import { loadClientBonuses } from "@/features/pages/client-bonuses-model";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldSet,
  FieldLegend,
} from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetcher, recordPath } from "@/lib/api";
import type { JsonSchema, RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  choiceLabel,
  commandFieldVisible,
  fieldLabel,
  hiddenField,
  isMoney,
  isPercent,
  mainFields,
  referenceModule,
  saleItemWithKind,
} from "./catalog";
import {
  effectiveSchema,
  bookingDraftChange,
  emptyValue,
  visibleField,
  type Draft,
  type FieldErrors,
} from "./schema-model";
import { BookingClientUnitPicker } from "./booking-client-unit-picker";
import { BookingServicePicker } from "./booking-service-picker";
import { BookingFormFields, BookingTimeFields } from "./booking-form-fields";
import { useBookingCatalog, useBookingDuration } from "./use-booking-duration";
import { bookingCreationReady } from "./booking-creation-readiness";
import { ClientCreateFields } from "./client-create-fields";
import { BranchSellerPicker } from "./branch-seller-picker";
import { TemplateSalePrice } from "./template-sale-price";
import { StaffCommandFields } from "./staff-command-fields";
import { BookingPriceSummary } from "./booking-price-summary";
import { bookingPriceMinor } from "./booking-price-model";
import { BookingClientSummary } from "@/features/visits/visit-client-summary";
import {
  BirthDatePicker,
  DatePicker,
  DateTimePicker,
} from "@/components/shared/date-time-picker";

export type ReferenceControlProps = {
  module: string;
  value: string;
  onChange: (value: string) => void;
  label: string;
  id?: string;
  invalid?: boolean;
  disabled?: boolean;
  filters?: Record<string, string>;
};
export type FormEnvironment = {
  code: string;
  root: Draft;
  actorEmployeeId?: string;
  branchId?: string;
  timeZone: string;
  errors: FieldErrors;
  disabled?: boolean;
  Reference: ComponentType<ReferenceControlProps>;
};

function BookingServiceDuration({
  serviceId,
  branchId,
  quantity,
}: {
  serviceId: string;
  branchId: string;
  quantity: number;
}) {
  const { networkId } = useWorkspace();
  const service = useSWR<RecordData>(
    serviceId
      ? `/v1/records/services/${encodeURIComponent(serviceId)}?networkId=${encodeURIComponent(networkId)}`
      : null,
    fetcher,
  );
  const offer = useSWR<RecordPage>(
    serviceId && branchId
      ? recordPath("service_offers", networkId, {
          "filter.service_id": serviceId,
          "filter.branch_id": branchId,
          "filter.active": "true",
          limit: 2,
        })
      : null,
    fetcher,
  );
  if (offer.data && offer.data.records.length !== 1)
    return (
      <p className="text-sm text-destructive" role="status">
        Услуга недоступна в этом филиале
      </p>
    );
  const minutesPerService = Number(
    offer.data?.records[0]?.duration_minutes ?? service.data?.duration_minutes,
  );
  const duration = minutesPerService * quantity;
  if (!Number.isSafeInteger(duration) || duration <= 0) return null;
  return (
    <p className="text-sm text-muted-foreground" role="status">
      Длительность {quantity === 1 ? "услуги" : "позиции"}: {duration} мин
    </p>
  );
}
type FieldsProps = {
  schema: JsonSchema;
  value: Draft;
  onChange: (value: Draft) => void;
  environment: FormEnvironment;
  path?: string;
  layout?: "primary" | "all" | "booking" | "client";
  className?: string;
  bookingClientActions?: ReactNode;
  bookingClientEditor?: ReactNode;
  bookingClientDetailsVisible?: boolean;
  onSelectExistingClient?: (record: RecordData | undefined) => void;
  bookingClientSelectedId?: string;
  onClientSelectionPending?: (pending: boolean) => void;
  onBookingReady?: (ready: boolean) => void;
};

export function SchemaFields({
  schema,
  value,
  onChange,
  environment,
  path = "",
  layout = "all",
  className,
  bookingClientActions,
  bookingClientEditor,
  bookingClientDetailsVisible = true,
  onSelectExistingClient,
  bookingClientSelectedId,
  onClientSelectionPending,
  onBookingReady,
}: FieldsProps) {
  if (environment.code === "WF-29" && !path && (!value.mode || value.mode === "staff")) return <StaffCommandFields value={value} onChange={onChange} disabled={environment.disabled}/>;
  const manualSalePrice =
    environment.code === "WF-08" &&
    !path &&
    Array.isArray(value.items) &&
    value.items.some(
      (item) =>
        item &&
        typeof item === "object" &&
        "unitPriceMinor" in item &&
        (item as Draft).unitPriceMinor !== undefined,
    );
  const presentationValues = !path
    ? bookingDraftChange(environment.code, value, value)
    : value;
  const resolved = effectiveSchema(schema, presentationValues),
    entries = Object.entries(resolved.properties ?? {})
      .filter(
        ([name]) =>
          visibleField(name, environment.code, value, path) &&
          commandFieldVisible(environment.code, path, name) &&
          !(environment.code === "WF-05" && !path &&
            (value.mode === "edit_retail" ? name !== "retailItems" :
              value.mode === "change_client" ? name !== "clientId" :
              name === "retailItems" || name === "clientId")) &&
          !(
            !path &&
            ["WF-01", "WF-02"].includes(environment.code) &&
            name === "fullName" &&
            !value.fullName &&
            resolved.properties?.firstName
          ) &&
          !(
            environment.code === "WF-06" &&
            !path &&
            value.stateId &&
            value.actionCode &&
            ["visitId", "stateId", "actionCode"].includes(name)
          ) &&
          !(
            environment.code === "WF-08" &&
            !path &&
            name === "reason" &&
            !manualSalePrice
          ),
      )
      .map(([name, field]): [string, JsonSchema] => [
        name,
        environment.code === "WF-08" &&
        /^items\.\d+$/.test(path) &&
        name === "kind" &&
        schema.properties?.kind?.enum
          ? { ...field, enum: schema.properties.kind.enum }
          : field,
      ]);
  if (environment.code === "WF-04" && !path) {
    const order = [
      "mode",
      "clientId",
      "branchId",
      "leadId",
      "sourceId",
      "employeeId",
      "startsAt",
      "endsAt",
      "resourceId",
      "items",
    ];
    entries.sort(([a], [b]) => {
      const rank = (name: string) => {
        const index = order.indexOf(name);
        return index < 0 ? order.length : index;
      };
      return rank(a) - rank(b);
    });
  }
  if (environment.code === "WF-08" && !path) {
    const order = [
      "clientId",
      "leadId",
      "branchId",
      "items",
      "sellerId",
      "sourceId",
      "bonus",
      "payment",
    ];
    entries.sort(([a], [b]) => {
      const rank = (name: string) => {
        const index = order.indexOf(name);
        return index < 0 ? order.length : index;
      };
      return rank(a) - rank(b);
    });
  }
  const primary =
    environment.code === "WF-08" && /^items\.\d+$/.test(path)
      ? new Set([
          "kind",
          "serviceId",
          "retailItemId",
          "productTemplateId",
          "quantity",
          "discountBps",
          ...(resolved.required ?? []),
        ])
      : new Set([
          ...mainFields(environment.code, resolved.required ?? [], value),
          ...(manualSalePrice ? ["reason"] : []),
        ]);
  const render = ([name, field]: [string, JsonSchema]) => (
    environment.code === "WF-08" && !path && name === "bonus"
      ? <SaleBonusFields key={name} draft={value} disabled={environment.disabled}
          error={environment.errors.bonus ?? environment.errors["bonus.amountMinor"]}
          onChange={(bonus) => onChange({ ...value, bonus })} />
      :
    <div key={name} className="contents"><SchemaField
      key={name}
      name={name}
      schema={field}
      value={value[name]}
      onChange={(next) =>
        onChange(
          environment.code === "WF-08" &&
            /^items\.\d+$/.test(path) &&
            name === "kind"
            ? saleItemWithKind(value, next)
            : { ...value, [name]: next },
        )
      }
      required={resolved.required?.includes(name)}
      environment={environment}
      path={path ? `${path}.${name}` : name}
      nestedClassName={className}
    />{environment.code === "WF-08" && /^items\.\d+$/.test(path) && name === "productTemplateId" && ["package","certificate"].includes(String(value.kind)) ? <TemplateSalePrice templateId={String(value.productTemplateId??"")} clientId={String(environment.root.clientId??"")} branchId={String(environment.root.branchId??environment.branchId??"")} kind={value.kind as "package"|"certificate"} quantity={String(value.quantity??"1")} discountPercent={value.discountBps === undefined ? undefined : String(value.discountBps)} /> : null}</div>
  );
  if (layout === "booking" && environment.code === "WF-04" && !path) {
    return <BookingCreationFields entries={entries} resolved={resolved} render={render}
      value={value} onChange={onChange} environment={environment}
      bookingClientActions={bookingClientActions} bookingClientEditor={bookingClientEditor} bookingClientDetailsVisible={bookingClientDetailsVisible}
      onBookingReady={onBookingReady} />;
  }
  if (layout === "client" && environment.code === "WF-01" && !path) {
    return <ClientCreateFields value={value} onChange={onChange} errors={environment.errors}
      disabled={environment.disabled} fieldNames={entries.map(([name]) => name)}
      renderField={(name) => { const entry = entries.find(([key]) => key === name); return entry ? render(entry) : null; }} />;
  }

  const extra =
    layout === "primary" ? entries.filter(([name]) => !primary.has(name)) : [];
  const disclosure = (label: string, fields: [string, JsonSchema][]) =>
    fields.length > 0 ? (
      <details
        key={label}
        open={fields.some(([name]) =>
          Object.keys(environment.errors).some(
            (errorPath) =>
              errorPath === (path ? `${path}.${name}` : name) ||
              errorPath.startsWith(`${path ? `${path}.` : ""}${name}.`),
          ),
        )}
      >
        <summary className="cursor-pointer py-2 font-medium">{label}</summary>
        <FieldGroup className="pt-4">{fields.map(render)}</FieldGroup>
      </details>
    ) : null;
  const disclosures =
    environment.code === "WF-08" && !path
      ? [
          disclosure(
            "Рассрочка",
            extra.filter(([name]) => name === "installments"),
          ),
          disclosure(
            "Дополнительно",
            extra.filter(([name]) => name !== "installments"),
          ),
        ]
      : (environment.code === "WF-08" && path === "payment") ||
          (environment.code === "WF-09" && !path)
        ? [disclosure("Распределить оплату вручную", extra)]
        : environment.code === "WF-08" && /^items\.\d+$/.test(path)
          ? [disclosure("Цена вручную", extra)]
          : [disclosure("Дополнительно", extra)];
  return (
    <FieldGroup className={className}>
      {entries
        .filter(([name]) => layout === "all" || primary.has(name))
        .map(render)}
      {disclosures}
    </FieldGroup>
  );
}

function SaleBonusFields({ draft, disabled, error, onChange }: {
  draft: Draft;
  disabled?: boolean;
  error?: string;
  onChange: (bonus: Draft | undefined) => void;
}) {
  const { networkId, identity } = useWorkspace();
  const clientId = String(draft.clientId ?? "");
  const branchId = String(draft.branchId ?? "");
  const context = { clientId, networkId, userId: identity.userId, actorId: "" };
  const { data, isValidating, error: loadError } = useSWR(
    clientId && branchId && !draft.visitId
      ? ["sale-bonuses", identity.userId, networkId, clientId, branchId] : null,
    () => loadClientBonuses(context, "", null, undefined, branchId),
  );
  const cards = (data?.saleCards ?? []).map(card => ({ ...card, maximumMinor: card.balanceMinor }));
  const bonus = draft.bonus as Draft | undefined;
  const cardId = String(bonus?.cardId ?? "");
  if (!cards.length && !cardId) return null;
  return (
    <FieldSet>
      <VisitBonusFields cards={cards} cardId={cardId} amount={String(bonus?.amountMinor ?? "")} showMaximum={false}
        disabled={Boolean(disabled || isValidating || loadError)}
        onCard={next => onChange(next ? { cardId: next, amountMinor: "" } : undefined)}
        onAmount={amountMinor => onChange({ cardId, amountMinor })} />
      {error ? <FieldError>{error}</FieldError> : null}
    </FieldSet>
  );
}

const EmployeeScheduleActions = dynamic(() =>
  import("@/features/calendar/employee-schedule-actions").then((module) => module.EmployeeScheduleActions),
  { ssr: false },
);

function BookingCreationFields({entries,resolved,render,value,onChange,environment,bookingClientActions,bookingClientEditor,bookingClientDetailsVisible,onBookingReady}: Pick<FieldsProps,"value"|"onChange"|"environment"|"bookingClientActions"|"bookingClientEditor"|"bookingClientDetailsVisible"|"onBookingReady"> & {
 entries: [string,JsonSchema][];resolved:JsonSchema;render:(entry:[string,JsonSchema])=>ReactNode;
}) {
 const id=useId();
 const [breakOpen, setBreakOpen] = useState(false);
 const {schema:workspaceSchema, networkId}=useWorkspace();
  const initialState = useSWR<RecordPage>(
    workspaceSchema.modules.some(
      (module) => module.handle === "lifecycle_states",
    ) &&
      (!workspaceSchema.permissions.readableModules ||
        workspaceSchema.permissions.readableModules.includes("lifecycle_states"))
      ? recordPath("lifecycle_states", networkId, {
          "filter.entity_kind": "visit",
          "filter.active": "true",
          limit: 500,
        })
      : null,
    fetcher,
  );
 const visitStates = (initialState.data?.records ?? []).filter(
   (state) => state.module === "lifecycle_states" && state.network_id === networkId,
 );
 const defaultStates = visitStates.filter((state) => state.is_initial === true);
 const defaultStateId = defaultStates.length === 1 ? defaultStates[0].recordID : undefined;
 const clientId=String(value.clientId??"");
  const clientScope = JSON.stringify([
    value.branchId,
    environment.branchId,
    workspaceSchema.actor,
    workspaceSchema.permissions,
  ]);
  const clientRecord = useSWR<RecordData>(
    clientId
      ? ["booking-summary-client", networkId, clientId, clientScope]
      : null,
    ([, network, client]: [string, string, string, string]) =>
      fetcher(
        `/v1/records/clients/${encodeURIComponent(client)}?networkId=${encodeURIComponent(network)}`,
      ),
    { keepPreviousData: false },
  );
 const branchId=String(value.branchId??environment.branchId??"");
 const employeeId = String(value.employeeId ?? "");
 const day = String(value.startsAt ?? "").split("T")[0];
 const canAddBreak = workspaceSchema.permissions.operations?.includes("work_interval") &&
   (!workspaceSchema.permissions.readableModules || workspaceSchema.permissions.readableModules.includes("work_intervals"));
 const catalog=useBookingCatalog(branchId,employeeId);
 const manualDuration=workspaceSchema.actor.superuser||workspaceSchema.permissions.operations?.includes("manual_duration");
 const lines=Array.isArray(value.items)?value.items as Draft[]:[];
 const duration=useBookingDuration({scopeKey:catalog.scope,startsAt:String(value.startsAt??""),endsAt:String(value.endsAt??""),items:lines,
 services:catalog.catalog?.services,timeZone:environment.timeZone,disabled:environment.disabled,
 onEndChange:(endsAt)=>onChange({...value,endsAt})});
 const automaticResource = resolved["x-resource-selection"] === "automatic";
 const clientReady = Boolean(clientId && clientRecord.data?.recordID === clientId && clientRecord.data?.network_id === networkId && !clientRecord.isValidating && !clientRecord.error);
 const ready=bookingCreationReady({items:lines,services:catalog.catalog?.services,loading:catalog.loading,error:catalog.error,notice:catalog.notice,
  draftEnd:String(value.endsAt??""),displayedEnd:duration.endsAt});
 useLayoutEffect(()=>{onBookingReady?.(ready);return()=>onBookingReady?.(false);},[ready,onBookingReady]);
    const byName = new Map(entries);
    const fields = (names: string[]) =>
      names.flatMap((name) =>
        byName.has(name) ? [render([name, byName.get(name)!])] : [],
      );
    const schedule = [
      "branchId",
      "employeeId",
      "endsAt",
      "note",
      "leadId",
      "sourceId",
    ];
    const client = ["clientId"];
    const owned = new Set([...schedule, ...client, "startsAt", "items", "sumDurations", "initialStateId", "retailItems"]);
    const showReason = !duration.automatic || Boolean(environment.errors.reason);
    if (showReason) owned.add("reason");
    const extra = entries.filter(([name]) => !owned.has(name) && !(automaticResource && name === "resourceId"));
    const itemSchema = byName.get("items")?.items;
    const items = Array.isArray(value.items) ? (value.items as Draft[]) : [];
    const retailAllowed = byName.has("retailItems");
    const goods = Array.isArray(value.retailItems) ? (value.retailItems as Draft[]) : [];
    const retail = useVisitRetailCatalog(branchId, retailAllowed);
    const retailControls = {
      items: goods,
      catalog: retail.data,
      disabled: environment.disabled,
      onChange: (next: Draft[]) => onChange({ ...value, retailItems: next.length ? next : undefined }),
    };
    const retailError = retail.error ? "Не удалось загрузить товары" :
      environment.errors.retailItems ?? Object.entries(environment.errors).find(([name]) => name.startsWith("retailItems."))?.[1];
    const itemProperties = Object.fromEntries(
      Object.entries(itemSchema?.properties ?? {}).filter(
        ([name]) => name !== "serviceId",
      ),
    );
    return (
      <BookingFormFields schedule={<>
            {fields(["branchId", "employeeId"])}
            {byName.has("startsAt") ? <BookingTimeFields
              id={id} startsAt={String(value.startsAt ?? "")} endsAt={duration.endsAt}
              onStartChange={(startsAt) => onChange({ ...value, startsAt })}
              onEndChange={duration.changeEnd} timeZone={environment.timeZone}
              required={resolved.required?.includes("startsAt")}
              endReadOnly={!manualDuration} disabled={environment.disabled}
              errors={environment.errors} /> : null}
            {canAddBreak ? (
              <Field>
                <FieldLabel htmlFor={`${id}-break`}>Технический перерыв</FieldLabel>
                <Button id={`${id}-break`} type="button" variant="outline" className="self-start"
                  disabled={environment.disabled || !branchId || !employeeId || !day}
                  onClick={() => setBreakOpen(true)}>
                  <Plus aria-hidden="true" data-icon="inline-start" /> Добавить
                </Button>
                {breakOpen && branchId && employeeId && day ? (
                  <EmployeeScheduleActions branchId={branchId} employeeId={employeeId} date={day}
                    action="add-break" onClose={() => setBreakOpen(false)} />
                ) : null}
              </Field>
            ) : null}
            {fields(["note"])}
            {showReason ? fields(["reason"]) : null}
            {extra.length || byName.has("leadId") || byName.has("sourceId") ? (
              <details
                open={extra.some(([name]) => Boolean(environment.errors[name])) || Boolean(environment.errors.leadId || environment.errors.sourceId) || Boolean(value.reason)}
              >
                <summary className="cursor-pointer py-2 font-medium">
                  Дополнительно
                </summary>
                <FieldGroup className="gap-4 pt-3">
                  {fields(["leadId", "sourceId"])}
                  {extra.map(render)}
                </FieldGroup>
              </details>
            ) : null}
        </>} services={<>
          <VisitStatusButtons
            choices={visitAttendanceChoices(visitStates)}
            selected={String(value.initialStateId ?? defaultStateId ?? "")}
            disabled={!resolved.properties?.initialStateId || environment.disabled || !workspaceSchema.permissions.actions.includes("WF-06")}
            onSelect={(stateId) => onChange({ ...value, initialStateId: stateId === defaultStateId ? undefined : stateId })}
          />
          {environment.errors.initialStateId ? <FieldError>{environment.errors.initialStateId}</FieldError> : null}
          {itemSchema ? (
            <BookingServicePicker
              renderSections={(selection, services) => <>
                {selection}
                <VisitSelectedRetail {...retailControls} />
                <BookingPriceSummary items={items} services={catalog.catalog?.services}
                  discountBps={value.discountBps} clientDiscountBps={clientRecord.data?.personal_discount_bps}
                  clientSelected={Boolean(clientId)} clientReady={clientReady}
                  loading={catalog.loading || clientRecord.isValidating}
                  retailTotal={retailDraftTotal(goods, retail.data)} />
                <VisitCompositionTabs services={services} retail={retailAllowed
                  ? <VisitRetailPicker {...retailControls} error={retailError} />
                  : <p className="text-sm text-muted-foreground">Товары недоступны</p>} />
              </>}
              automaticResource={automaticResource}
              employeeLabel={value.employeeId ? <ReferenceLabel module="employees" value={value.employeeId} /> : undefined}
              items={items}
              onChange={(next) => onChange({ ...value, items: next })}
              branchId={String(value.branchId ?? environment.branchId ?? "")}
              employeeId={String(value.employeeId ?? "")}
              disabled={environment.disabled}
              error={
                environment.errors.items ??
                Object.entries(environment.errors).find(([name]) =>
                  /^items\.\d+\.serviceId$/.test(name),
                )?.[1]
              }
              maxItems={byName.get("items")?.maxItems ?? 50}
              renderItem={(item, index, service) => {
                const itemPath = `items.${index}`;
                const updateItem = (next: Draft) => onChange({
                  ...value,
                  items: items.map((old, position) => position === index ? next : old),
                });
                const editable = (name: string) => {
                  const field = itemProperties[name];
                  return field ? <SchemaField name={name} schema={field} value={item[name]}
                    onChange={(next) => updateItem({ ...item, [name]: next })}
                    required={itemSchema.required?.includes(name)} environment={environment}
                    path={`${itemPath}.${name}`} /> : null;
                };
                const total = catalog.loading || clientRecord.isValidating ? undefined : bookingPriceMinor(
                  [item], catalog.catalog?.services, value.discountBps,
                  clientId ? clientRecord.data?.personal_discount_bps : "0", clientReady || !clientId,
                );
                const remaining = Object.fromEntries(Object.entries(itemProperties).filter(([name]) =>
                  !["quantity", "discountBps", "clientProductUnitId"].includes(name) &&
                  !(automaticResource && name === "resourceId"),
                ));
                return <>
                  <FieldGroup className="flex flex-row flex-wrap items-start gap-3">
                    {itemProperties.quantity ? <div className="w-24 min-w-0">{editable("quantity")}</div> : null}
                    <Field className="w-32 min-w-0"><FieldLabel htmlFor={`${id}-${index}-price`}>Цена</FieldLabel>
                      <Input id={`${id}-${index}-price`} readOnly value={service?.priceMinor === undefined ? "—" : money(service.priceMinor)} /></Field>
                    {itemProperties.discountBps ? <div className="w-28 min-w-0">{editable("discountBps")}</div> : null}
                    <Field className="w-32 min-w-0"><FieldLabel htmlFor={`${id}-${index}-total`}>Итого</FieldLabel>
                      <Input id={`${id}-${index}-total`} readOnly value={total === undefined ? "—" : money(total)} /></Field>
                  </FieldGroup>
                  {Object.keys(remaining).length ? <SchemaFields
                    schema={{ ...itemSchema, properties: remaining, required: [
                      ...(itemSchema.required ?? []).filter((name) => name in remaining),
                      ...(!automaticResource && service?.requiresResource && !value.resourceId ? ["resourceId"] : []),
                    ] }} value={item} onChange={updateItem} environment={environment} path={itemPath} /> : null}
                </>;
              }}
            />
          ) : null}

        </>} client={<>
          {!bookingClientEditor && !clientId ? <FieldGroup className="gap-4">{fields(client)}</FieldGroup> : null}
          {bookingClientActions}
          {bookingClientDetailsVisible ? <BookingClientSummary clientId={clientId} branchId={branchId} /> : null}
          {bookingClientEditor}
        </>} />
    );
}

type SchemaFieldProps = {
  name: string;
  schema: JsonSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  required?: boolean;
  environment: FormEnvironment;
  path: string;
  nestedClassName?: string;
};
export function SchemaField({
  name,
  schema,
  value,
  onChange,
  required,
  environment,
  path,
  nestedClassName,
}: SchemaFieldProps) {
  const incomeCategory =
    name === "categoryId" &&
    (environment.code === "WF-09" ||
      (environment.code === "WF-08" && path === "payment.categoryId"));
  const id = useId(),
    error = environment.errors[path],
    label = incomeCategory
      ? "Статья прихода"
      : environment.code === "WF-04" && name === "sourceId"
        ? "Источник новой сделки"
        : environment.code === "WF-04" && name === "clientProductUnitId"
          ? "Абонемент или сертификат"
          : fieldLabel(name, schema),
    disabled = environment.disabled;
  const explicitModule =
    typeof schema["x-reference"] === "string"
      ? schema["x-reference"]
      : undefined;
  const reference =
    explicitModule ?? referenceModule(name, environment.code, environment.root);
  const { Reference } = environment;
  const options =
    schema.enum?.filter(
      (option) =>
        !(environment.code === "WF-04" && name === "mode" &&
          ["work_interval", "work_interval_delete"].includes(String(option)) &&
          option !== value) &&
        !(
          environment.code === "WF-05" &&
          name === "mode" &&
          option === "edit"
        ) &&
        !(
          environment.code === "WF-01" &&
          name === "mode" &&
          option === "name_classification"
        ),
    ) ??
    (schema.const !== undefined && schema.type !== "boolean"
      ? [schema.const as string]
      : undefined);
  const optionLabel = (option: unknown) =>
    (schema["x-labels"] as Record<string, string> | undefined)?.[
      String(option)
    ] ?? choiceLabel(option);
  const filters: Record<string, string> = {};
  if (name === "stateId")
    filters["filter.entity_kind"] =
      environment.code === "WF-03" ? "lead" : "visit";
  if (["contactId", "threadId"].includes(name) && environment.root.clientId)
    filters["filter.client_id"] = String(environment.root.clientId);
  if (
    name === "leadId" &&
    environment.code === "WF-08" &&
    environment.root.clientId
  )
    filters["filter.client_id"] = String(environment.root.clientId);
  if (
    ["resourceId", "cashAccountId"].includes(name) &&
    (environment.root.branchId || environment.branchId)
  )
    filters["filter.branch_id"] = String(
      environment.root.branchId || environment.branchId,
    );
  if (name === "cashAccountId" || name === "retailItemId") filters["filter.active"] = "true";
  if (incomeCategory) {
    filters["filter.kind"] = "income";
    filters["filter.active"] = "true";
  }
  if (name === "saleItemId" && environment.root.saleId)
    filters["filter.sale_id"] = String(environment.root.saleId);
  if (name === "visitItemId" && environment.root.visitId)
    filters["filter.visit_id"] = String(environment.root.visitId);
  const bookingLead =
    name === "leadId" && ["WF-04", "WF-07"].includes(environment.code);
  if (bookingLead && environment.root.clientId)
    filters["filter.client_id"] = String(environment.root.clientId);
  const common = {
    id,
    disabled,
    "aria-invalid": Boolean(error),
    "aria-describedby": error ? `${id}-error` : undefined,
  };
  if (hiddenField(name)) return null;
  if (environment.code === "WF-08" && name === "sellerId") return <BranchSellerPicker id={id} label={label} value={String(value??"")} onChange={onChange} disabled={disabled} branchId={String(environment.root.branchId??environment.branchId??"")} preferredEmployeeId={environment.actorEmployeeId}/>;
  if (schema.type === "array") {
    const items = Array.isArray(value) ? value : [];
    return (
      <FieldSet disabled={disabled} data-invalid={Boolean(error)}>
        <FieldLegend>
          {label}
          {required ? " *" : ""}
        </FieldLegend>
        <FieldGroup>
          {items.map((item, index) => (
            <FieldSet key={index} className="rounded-lg border p-4">
              <FieldLegend variant="label">
                {environment.code === "WF-08" && path === "items"
                  ? `Позиция ${index + 1}`
                  : `${label}: ${index + 1}`}
              </FieldLegend>
              <SchemaField
                name={name}
                schema={schema.items ?? { type: "string" }}
                value={item}
                required={environment.code === "WF-08" && path === "items"}
                onChange={(next) =>
                  onChange(
                    items.map((old, position) =>
                      position === index ? next : old,
                    ),
                  )
                }
                environment={environment}
                path={`${path}.${index}`}
                nestedClassName={nestedClassName}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="self-start"
                onClick={() =>
                  onChange(items.filter((_, position) => position !== index))
                }
              >
                <Trash2 data-icon="inline-start" />
                Удалить позицию {index + 1}
              </Button>
            </FieldSet>
          ))}
          <Button
            type="button"
            variant="outline"
            className="self-start"
            disabled={disabled || items.length >= (schema.maxItems ?? 1000)}
            onClick={() => onChange([...items, emptyValue(schema.items ?? {})])}
          >
            <Plus data-icon="inline-start" />
            Добавить
          </Button>
          {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
        </FieldGroup>
      </FieldSet>
    );
  }
  const resolved = effectiveSchema(
    schema,
    value && typeof value === "object" ? (value as Draft) : {},
  );
  if (environment.code === "WF-08" && /^items\.\d+$/.test(path))
    return (
      <>
        <SchemaFields
          schema={schema}
          value={(value as Draft) ?? {}}
          onChange={onChange}
          environment={environment}
          path={path}
          layout="primary"
        />
        {error ? <FieldError>{error}</FieldError> : null}
      </>
    );
  if (environment.code === "WF-08" && path === "payment") {
    const payment =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Draft)
        : undefined;
    return (
      <FieldSet disabled={disabled} data-invalid={Boolean(error)}>
        <FieldLegend>Оплата</FieldLegend>
        <ToggleGroup
          type="single"
          variant="outline"
          value={payment ? "now" : "later"}
          onValueChange={(next) => {
            if (next) onChange(next === "now" ? emptyValue(schema) : undefined);
          }}
          aria-label="Когда принять оплату"
          disabled={disabled}
          className="flex-wrap justify-start"
        >
          <ToggleGroupItem value="now">Принять сейчас</ToggleGroupItem>
          <ToggleGroupItem value="later">Без нового платежа</ToggleGroupItem>
        </ToggleGroup>
        {payment ? (
          <SchemaFields
            schema={schema}
            value={payment}
            onChange={onChange}
            environment={environment}
            path={path}
            layout="primary"
          />
        ) : null}
        {error ? <FieldError>{error}</FieldError> : null}
      </FieldSet>
    );
  }
  if (schema["x-widget"] === "json")
    return (
      <Field
        className="lg:col-span-2"
        data-invalid={Boolean(error)}
        data-disabled={disabled}
      >
        <FieldLabel htmlFor={id}>
          {label}
          {required ? " *" : ""}
        </FieldLabel>
        <Textarea
          {...common}
          rows={8}
          value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
        <FieldDescription>
          Структурированные настройки в формате JSON. Изменение применяется
          после сохранения.
        </FieldDescription>
        {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
      </Field>
    );
  if (
    schema.type === "object" ||
    schema.oneOf ||
    Object.keys(resolved.properties ?? {}).length
  ) {
    const objectValue =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Draft)
        : undefined;
    return (
      <FieldSet disabled={disabled}>
        <FieldLegend>
          {label}
          {required ? " *" : ""}
        </FieldLegend>
        {!objectValue && !required ? (
          <Button
            type="button"
            variant="outline"
            className="self-start"
            onClick={() => onChange(emptyValue(schema))}
          >
            <Plus data-icon="inline-start" />
            Добавить {label.toLowerCase()}
          </Button>
        ) : (
          <>
            {Object.keys(resolved.properties ?? {}).length ? (
              <SchemaFields
                className={nestedClassName}
                schema={schema}
                value={objectValue ?? {}}
                onChange={onChange}
                environment={environment}
                path={path}
                layout={
                  environment.code === "WF-08" && /^items\.\d+$/.test(path)
                    ? "primary"
                    : "all"
                }
              />
            ) : (
              <ObjectEntries
                value={objectValue ?? {}}
                onChange={onChange}
                schema={schema}
                environment={environment}
                path={path}
              />
            )}
            {!required ? (
              <Button
                type="button"
                variant="ghost"
                className="self-start"
                onClick={() => onChange(undefined)}
              >
                Убрать {label.toLowerCase()}
              </Button>
            ) : null}
          </>
        )}
        {error ? <FieldError>{error}</FieldError> : null}
      </FieldSet>
    );
  }
  let control;
  if (schema.type === "boolean")
    control = (
      <Checkbox
        {...common}
        checked={value === true}
        onCheckedChange={(next) => onChange(next === true)}
      />
    );
  else if (options && options.length >= 2 && options.length <= 7)
    control = (
      <ToggleGroup
        type="single"
        variant="outline"
        value={String(value ?? "")}
        onValueChange={(next) => onChange(next || undefined)}
        aria-labelledby={`${id}-label`}
        aria-invalid={Boolean(error)}
        disabled={disabled}
        className="flex-wrap justify-start"
      >
        {options.map((option) => (
          <ToggleGroupItem key={String(option)} value={String(option)} disabled={environment.code === "WF-04" && name === "mode" && ["work_interval", "work_interval_delete"].includes(String(option))}>
            {optionLabel(option)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    );
  else if (options)
    control = (
      <NativeSelect
        {...common}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value || undefined)}
      >
        <NativeSelectOption value="">
          {schema.const === "work_interval"
            ? "Запись клиента"
            : schema.const === "resolve"
              ? "Изменить сопоставление"
              : schema.const === "check"
                ? "Обработать событие"
                : "Выберите…"}
        </NativeSelectOption>
        {options.map((option) => (
          <NativeSelectOption key={String(option)} value={String(option)} disabled={environment.code === "WF-04" && name === "mode" && ["work_interval", "work_interval_delete"].includes(String(option))}>
            {optionLabel(option)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    );
  else if (
    reference === "client_product_units" &&
    environment.code === "WF-04" &&
    /^items\.\d+\.clientProductUnitId$/.test(path)
  ) {
    const index = Number(path.split(".")[1]);
    const bookingItem = Array.isArray(environment.root.items)
      ? (environment.root.items[index] as Draft | undefined)
      : undefined;
    control = (
      <BookingClientUnitPicker
        id={id}
        clientId={String(environment.root.clientId ?? "")}
        branchId={String(environment.root.branchId ?? "")}
        serviceId={String(bookingItem?.serviceId ?? "")}
        startsAt={String(environment.root.startsAt ?? "")}
        value={String(value ?? "")}
        onChange={onChange}
        invalid={Boolean(error)}
        disabled={disabled}
      />
    );
  } else if (reference)
    control = (
      <Reference
        module={reference}
        value={String(value ?? "")}
        onChange={onChange}
        label={label}
        id={id}
        invalid={Boolean(error)}
        disabled={
          disabled ||
          (bookingLead &&
            (!environment.root.clientId || !environment.root.branchId))
        }
        filters={filters}
      />
    );
  else if (["note", "text", "reason", "description"].includes(name))
    control = (
      <Textarea
        {...common}
        rows={name === "text" ? 5 : 3}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value)}
        maxLength={
          typeof schema.maxLength === "number" ? schema.maxLength : undefined
        }
      />
    );
  else if (schema.format === "date-time")
    control = (
      <DateTimePicker
        {...common}
        value={String(value ?? "")}
        onChange={onChange}
        timeZone={environment.timeZone}
        required={required}
      />
    );
  else if (schema.format === "date") {
    const DateField = name === "birthDate" ? BirthDatePicker : DatePicker;
    control = (
      <DateField
        {...common}
        name={path}
        value={String(value ?? "")}
        onChange={onChange}
        required={required}
        timeZone={environment.timeZone}
      />
    );
  } else
    control = (
      <Input
        {...common}
        name={path}
        type={name === "phone" ? "tel" : name === "email" ? "email" : "text"}
        step={
          schema.format === "date-time" && environment.code === "WF-04"
            ? 60
            : schema.format === "date-time"
              ? 1
              : undefined
        }
        inputMode={
          isMoney(name) ||
          isPercent(name) ||
          schema.type === "integer" ||
          /quantity|hours|shifts/.test(name)
            ? "decimal"
            : undefined
        }
        autoComplete={
          name === "fullName"
            ? "name"
            : name === "firstName"
              ? "given-name"
              : name === "lastName"
                ? "family-name"
                : name === "middleName"
                  ? "additional-name"
                  : name === "email"
                    ? "email"
                    : name === "phone"
                      ? "tel"
                      : "off"
        }
        spellCheck={name === "email" ? false : undefined}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  return (
    <Field
      className={
        ["note", "text", "reason", "description"].includes(name)
          ? "lg:col-span-2"
          : undefined
      }
      data-invalid={Boolean(error)}
      data-disabled={disabled}
      orientation={schema.type === "boolean" ? "horizontal" : "vertical"}
    >
      {schema.type === "boolean" ? control : null}
      <FieldLabel htmlFor={id} id={`${id}-label`}>
        {label}
        {required ? " *" : ""}
      </FieldLabel>
      {schema.type !== "boolean" ? control : null}
      {environment.code === "WF-04" &&
      name === "serviceId" &&
      /^items\.\d+\.serviceId$/.test(path) &&
      value ? (
        <BookingServiceDuration
          serviceId={String(value)}
          branchId={String(environment.root.branchId ?? "")}
          quantity={Number(
            (Array.isArray(environment.root.items)
              ? (environment.root.items[Number(path.split(".")[1])] as Draft)
                  ?.quantity
              : undefined) ?? 1,
          )}
        />
      ) : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </Field>
  );
}

function BookingStartFields({
  value,
  onChange,
  required,
  environment,
}: {
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  environment: FormEnvironment;
}) {
  const id = useId();
  const error = environment.errors.startsAt;
  return (
    <FieldSet data-invalid={Boolean(error)} disabled={environment.disabled}>
      <FieldLegend variant="label">
        Дата и время{required ? " *" : ""}
      </FieldLegend>
      <DateTimePicker
        id={id}
        value={value}
        onChange={onChange}
        disabled={environment.disabled}
        required={required}
        timeZone={environment.timeZone}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </FieldSet>
  );
}

function ObjectEntries({
  value,
  onChange,
  schema,
  environment,
  path,
}: {
  value: Draft;
  onChange: (value: Draft) => void;
  schema: JsonSchema;
  environment: FormEnvironment;
  path: string;
}) {
  const entries = Object.entries(value),
    supplied =
      typeof schema.additionalProperties === "object"
        ? (schema.additionalProperties as JsonSchema)
        : undefined;
  return (
    <FieldGroup>
      {entries.map(([key, item], index) => (
        <FieldSet key={index} className="rounded-lg border p-3">
          <FieldLegend variant="label">Параметр {index + 1}</FieldLegend>
          <Field>
            <FieldLabel htmlFor={`${path}-key-${index}`}>
              Название параметра
            </FieldLabel>
            <Input
              id={`${path}-key-${index}`}
              value={key}
              onChange={(e) => {
                const next = Object.fromEntries(
                  entries.map(([oldKey, oldValue], i) => [
                    i === index ? e.target.value : oldKey,
                    oldValue,
                  ]),
                );
                onChange(next);
              }}
            />
          </Field>
          {!supplied ? (
            <Field>
              <FieldLabel htmlFor={`${path}-type-${index}`}>
                Тип значения
              </FieldLabel>
              <NativeSelect
                id={`${path}-type-${index}`}
                value={Array.isArray(item) ? "array" : typeof item}
                onChange={(e) =>
                  onChange({
                    ...value,
                    [key]:
                      e.target.value === "object"
                        ? {}
                        : e.target.value === "array"
                          ? []
                          : e.target.value === "boolean"
                            ? false
                            : "",
                  })
                }
              >
                <NativeSelectOption value="string">Текст</NativeSelectOption>
                <NativeSelectOption value="boolean">
                  Да / нет
                </NativeSelectOption>
                <NativeSelectOption value="object">
                  Группа параметров
                </NativeSelectOption>
                <NativeSelectOption value="array">Список</NativeSelectOption>
              </NativeSelect>
            </Field>
          ) : null}
          <SchemaField
            name="value"
            schema={
              supplied ?? {
                type: Array.isArray(item) ? "array" : typeof item,
                title: "Значение",
                ...(Array.isArray(item) ? { items: { type: "string" } } : {}),
              }
            }
            value={item}
            onChange={(next) => onChange({ ...value, [key]: next })}
            environment={environment}
            path={`${path}.${key}`}
          />
          <Button
            type="button"
            variant="ghost"
            className="self-start"
            onClick={() =>
              onChange(
                Object.fromEntries(entries.filter(([name]) => name !== key)),
              )
            }
          >
            <Trash2 data-icon="inline-start" />
            Удалить параметр
          </Button>
        </FieldSet>
      ))}
      <Button
        type="button"
        variant="outline"
        className="self-start"
        onClick={() => {
          let i = entries.length + 1;
          while (Object.hasOwn(value, `параметр_${i}`)) i++;
          onChange({ ...value, [`параметр_${i}`]: "" });
        }}
      >
        <Plus data-icon="inline-start" />
        Добавить параметр
      </Button>
    </FieldGroup>
  );
}
