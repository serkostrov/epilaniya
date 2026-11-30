"use client";

import { BirthDatePicker } from "@/components/shared/date-time-picker";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LoaderCircle, Pencil, RotateCcw, Save } from "lucide-react";
import { toast } from "sonner";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordValue } from "@/features/records/record-value";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  clientProfileDraft,
  clientProfileRequest,
  restoredClientProfileDraft,
  ClientProfileValidationError,
  type ClientProfileContext,
  type ClientProfileDraft,
} from "./client-profile-model";
import { ClientProfileSession } from "./client-profile-session";
import { ClientPhoneMatch } from "./client-phone-match";
import type { RelinkResult } from "./client-relink-model";
import { AlertTitle } from "@/components/ui/alert";
import { ClientProfileColumns } from "./client-card-layout";
import { ClientNameFields, ClientNoteField } from "./client-profile-fields";

type Props = {
  client: RecordData;
  currentLeadId?: string;
  onRelinked?: (result: RelinkResult, openTarget: boolean) => void;
  onRelinkLockChange?: (locked: boolean) => void;
  contacts?: RecordData[];
  onSaved: (client: RecordData) => void;
  onPhoneEdit?: (contact: RecordData) => void;
  onCancel?: () => void;
  children?: ReactNode;
};

/** Inline client editing: center fields, right comment, no second client dialog. */
export function ClientProfile(props: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId: props.client.recordID,
  };
  const properties =
    schema.workflows.find((workflow) => workflow.code === "WF-01")?.inputSchema
      .properties ?? {};
  const editableFields = schema.permissions.actions.includes("WF-01")
    ? [
        "fullName",
        "firstName",
        "lastName",
        "middleName",
        "birthDate",
        "note",
        "personalDiscountBps",
        "responsibleEmployeeId",
      ].filter(
        (field) =>
          Object.hasOwn(properties, field) &&
          (field !== "responsibleEmployeeId" ||
            (schema.modules.some((module) => module.handle === "employees") &&
              (!schema.permissions.readableModules ||
                schema.permissions.readableModules.includes("employees")))) &&
          (field !== "personalDiscountBps" ||
            schema.permissions.operations?.includes("personal_discount")),
      )
    : [];
  if (
    schema.permissions.actions.includes("WF-01") &&
    (props.client.active === true || props.client.active === "true") &&
    !props.client.merged_into_id &&
    props.contacts !== undefined &&
    !props.contacts.some(
      (contact) =>
        contact.kind === "phone" &&
        (contact.active === true || contact.active === "true"),
    )
  )
    editableFields.push("phone");
  const structuredNames =
    ["firstName", "lastName", "middleName"].some((field) =>
      Object.hasOwn(properties, field),
    ) ||
    [
      props.client.first_name,
      props.client.last_name,
      props.client.middle_name,
    ].some((value) => typeof value === "string" && value.length > 0);
  const scope = JSON.stringify([
    context,
    schema.actor,
    schema.permissions,
    properties,
    props.currentLeadId,
  ]);
  const fields = structuredNames
    ? editableFields.filter((field) => field !== "fullName")
    : editableFields;
  return (
    <ScopedClientProfile
      key={scope}
      {...props}
      context={context}
      editableFields={fields}
      structuredNames={structuredNames}
    />
  );
}

function ScopedClientProfile({
  client,
  currentLeadId,
  onRelinked,
  onRelinkLockChange,
  contacts = [],
  onSaved,
  onPhoneEdit,
  onCancel,
  children,
  context,
  editableFields,
  structuredNames,
}: Props & {
  context: ClientProfileContext;
  editableFields: string[];
  structuredNames: boolean;
}) {
  const { schema } = useWorkspace();
  const [linkLocked, setLinkLocked] = useState(false);
  const [linkedClient, setLinkedClient] = useState<{
    id: string;
    name: string;
  }>();
  const [baseline, setBaseline] = useState(client);
  const [draft, setDraft] = useState(() => clientProfileDraft(client));
  const [phase, setPhase] = useState<ProfilePhase>("ready");
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState<keyof ClientProfileDraft>();
  const responsibleId = useId();
  const [session, setSession] = useState<ClientProfileSession>();
  const active = useRef(false);
  const busy = useRef(false);
  const editable = editableFields.length > 0;
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(clientProfileDraft(baseline));
  const changedRevision = baseline.revision !== client.revision;
  useLayoutEffect(() => {
    active.current = true;
    let current: ClientProfileSession | undefined;
    if (editable) {
      try {
        current = new ClientProfileSession(context, window.sessionStorage);
        setSession(current);
        if (current.intent) {
          setDraft(restoredClientProfileDraft(client, current.intent.request));
          setPhase(current.intent.state === "unknown" ? "unknown" : "conflict");
        }
      } catch (failure) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось прочитать операцию.",
        );
        setPhase("storage-error");
      }
    }
    return () => {
      active.current = false;
      current?.stop();
    };
    // The wrapper remounts this fixed-context session when its actor or permissions change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (
      client.revision !== baseline.revision &&
      !dirty &&
      phase === "ready" &&
      !busy.current
    ) {
      setBaseline(client);
      setDraft(clientProfileDraft(client));
    }
  }, [client, baseline.revision, dirty, phase]);
  useEffect(() => {
    if (!dirty && phase !== "saving" && phase !== "unknown" && !linkLocked)
      return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, phase, linkLocked]);

  async function submit() {
    if (
      !active.current ||
      linkLocked ||
      !session ||
      busy.current ||
      phase === "conflict" ||
      phase === "storage-error" ||
      (changedRevision && phase !== "unknown")
    )
      return;
    let request: Record<string, unknown> | null;
    try {
      request =
        session.intent?.state === "unknown"
          ? session.intent.request
          : clientProfileRequest(context, baseline, draft, editableFields);
    } catch (failure) {
      setErrorField(
        failure instanceof ClientProfileValidationError
          ? failure.field
          : undefined,
      );
      setError(
        failure instanceof Error ? failure.message : "Проверьте поля клиента.",
      );
      return;
    }
    if (!request) return;
    busy.current = true;
    setPhase("saving");
    setError("");
    setErrorField(undefined);
    const result = await session.submit(request);
    busy.current = false;
    if (!active.current) return;
    if ("ignored" in result) {
      setPhase("storage-error");
      setError(
        "Сохранённая операция изменилась. Обновите карточку и проверьте результат.",
      );
    } else if ("client" in result) {
      setBaseline(result.client);
      setDraft(clientProfileDraft(result.client));
      setPhase("ready");
      onSaved(result.client);
      toast.success("Данные клиента сохранены");
    } else {
      setError(result.error);
      setErrorField(result.field);
      setPhase(
        session.intent?.state === "unknown"
          ? "unknown"
          : result.conflict
            ? "conflict"
            : "ready",
      );
    }
  }
  async function reload() {
    if (
      !session ||
      busy.current ||
      phase === "unknown" ||
      phase === "storage-error"
    )
      return;
    busy.current = true;
    setPhase("saving");
    try {
      const fresh = await session.reload();
      if (!active.current) return;
      if (!fresh)
        throw new Error("Сохранённая операция изменилась. Обновите карточку.");
      setBaseline(fresh);
      setDraft(clientProfileDraft(fresh));
      setPhase("ready");
      setError("");
      onSaved(fresh);
    } catch (failure) {
      if (active.current) {
        setPhase("conflict");
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось обновить клиента.",
        );
      }
    } finally {
      busy.current = false;
    }
  }
  return (
    <ClientProfileView
      client={baseline}
      contacts={contacts}
      draft={draft}
      editableFields={editableFields}
      structuredNames={structuredNames}
      status={{
        phase,
        error,
        errorField,
        changedRevision:
          changedRevision && dirty && phase !== "unknown" && phase !== "saving",
      }}
      onChange={(field, value) => {
        setDraft((current) => ({ ...current, [field]: value }));
        setError("");
        setErrorField(undefined);
      }}
      onSubmit={() => void submit()}
      onReload={() => void reload()}
      onPhoneEdit={
        phase === "ready" && !dirty && !linkLocked ? onPhoneEdit : undefined
      }
      locked={linkLocked}
      onCancel={phase !== "saving" && !linkLocked ? onCancel : undefined}
      phoneMatch={
        <>
          {linkedClient ? (
            <Alert>
              <AlertTitle>
                {linkedClient.name
                  ? `Сделка связана с клиентом «${linkedClient.name}»`
                  : "Сделка связана с клиентом"}
              </AlertTitle>
              <AlertDescription>
                <Button type="button" variant="outline" asChild>
                  <a
                    href={`/clients/${linkedClient.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Открыть карточку
                  </a>
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <ClientPhoneMatch
            context={{ ...context, leadId: currentLeadId }}
            phone={draft.phone ?? ""}
            enabled={
              editableFields.includes("phone") &&
              phase === "ready" &&
              !changedRevision &&
              schema.permissions.actions.includes("WF-03") &&
              schema.permissions.actions.includes("WF-18")
            }
            onLockChange={(value) => {
              setLinkLocked(value);
              onRelinkLockChange?.(value);
            }}
            onLinked={(result, name) => {
              const otherDirty =
                JSON.stringify({ ...draft, phone: "" }) !==
                JSON.stringify(clientProfileDraft(baseline));
              setDraft((current) => ({ ...current, phone: "" }));
              setLinkedClient({ id: result.targetClientId, name });
              setLinkLocked(false);
              onRelinkLockChange?.(false);
              onRelinked?.(result, !otherDirty);
            }}
          />
        </>
      }
      additional={
        <>
          <ClientProfileAdditional
            client={baseline}
            omit={
              editableFields.includes("responsibleEmployeeId")
                ? ["responsible_employee_id"]
                : []
            }
          />
          {children}
        </>
      }
      responsibleControl={
        editableFields.includes("responsibleEmployeeId") ? (
          <>
            <FieldLabel htmlFor={responsibleId}>
              Ответственный сотрудник
            </FieldLabel>
            <ReferencePicker
              id={responsibleId}
              module="employees"
              label="Ответственный сотрудник"
              value={draft.responsibleEmployeeId}
              onChange={(value) => {
                setDraft((current) => ({
                  ...current,
                  responsibleEmployeeId: value,
                }));
                setError("");
                setErrorField(undefined);
              }}
              disabled={phase !== "ready" || changedRevision || linkLocked}
              invalid={errorField === "responsibleEmployeeId"}
            />
          </>
        ) : undefined
      }
    />
  );
}

type ProfilePhase =
  "ready" | "saving" | "unknown" | "conflict" | "storage-error";
export type ClientProfileViewProps = {
  client: RecordData;
  contacts: RecordData[];
  draft: ClientProfileDraft;
  editableFields: readonly string[];
  structuredNames: boolean;
  status: {
    phase: ProfilePhase;
    error?: string;
    errorField?: keyof ClientProfileDraft;
    changedRevision?: boolean;
  };
  onChange: (field: keyof ClientProfileDraft, value: string) => void;
  onSubmit: () => void;
  onReload: () => void;
  onPhoneEdit?: (contact: RecordData) => void;
  onCancel?: () => void;
  additional?: ReactNode;
  responsibleControl?: ReactNode;
  phoneMatch?: ReactNode;
  locked?: boolean;
};

/** Presentation-only counterpart for isolated stories and form semantics checks. */
export function ClientProfileView({
  client,
  contacts,
  draft,
  editableFields,
  structuredNames,
  status,
  onChange,
  onSubmit,
  onReload,
  onPhoneEdit,
  onCancel,
  additional,
  responsibleControl,
  phoneMatch,
  locked: externallyLocked,
}: ClientProfileViewProps) {
  const id = useId();
  const formId = `${id}-profile`;
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (status.errorField)
      form.current
        ?.querySelector<HTMLElement>(
          `[name="${status.errorField}"], [data-profile-field="${status.errorField}"] button`,
        )
        ?.focus();
  }, [status.errorField, status.error]);
  const locked =
    Boolean(externallyLocked) ||
    status.phase !== "ready" ||
    Boolean(status.changedRevision);
  const activeContacts = contacts.filter(
    (contact) => contact.active === true || contact.active === "true",
  );
  const canEdit = editableFields.length > 0;
  const nameFields = structuredNames
    ? (["lastName", "firstName", "middleName"] as const)
    : (["fullName"] as const);
  return (
    <ClientProfileColumns
      additional={
        <>
          <ClientNoteField
            id={id}
            value={draft.note}
            onChange={(value) => onChange("note", value)}
            form={formId}
            disabled={locked}
            readOnly={!editableFields.includes("note")}
          />
          {additional}
        </>
      }
      footer={
        <>
          {status.error && status.errorField !== "phone" ? (
            <FieldError id={`${id}-error`}>{status.error}</FieldError>
          ) : null}
          {status.phase === "unknown" ? (
            <Alert>
              <AlertDescription>
                Результат сохранения неизвестен. Повторите тот же запрос без
                изменений.
              </AlertDescription>
            </Alert>
          ) : null}
          {status.changedRevision || status.phase === "conflict" ? (
            <Alert>
              <AlertDescription>
                Карточка изменилась. Обновите данные перед сохранением.
              </AlertDescription>
            </Alert>
          ) : null}
          {canEdit ? (
            <div className="flex flex-wrap justify-end gap-2">
              {onCancel ? (
                <Button type="button" variant="outline" onClick={onCancel}>
                  Вернуться
                </Button>
              ) : null}
              {status.changedRevision || status.phase === "conflict" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={status.phase === "saving"}
                  onClick={onReload}
                >
                  <RotateCcw aria-hidden="true" data-icon="inline-start" />
                  Обновить данные
                </Button>
              ) : (
                <Button
                  type="submit"
                  form={formId}
                  disabled={
                    status.phase === "saving" ||
                    status.phase === "storage-error" ||
                    externallyLocked
                  }
                >
                  {status.phase === "saving" ? (
                    <LoaderCircle
                      aria-hidden="true"
                      data-icon="inline-start"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : (
                    <Save aria-hidden="true" data-icon="inline-start" />
                  )}
                  {status.phase === "saving"
                    ? "Сохраняем…"
                    : status.phase === "unknown"
                      ? "Повторить сохранение"
                      : "Сохранить данные"}
                </Button>
              )}
            </div>
          ) : null}
        </>
      }
    >
      <form
        ref={form}
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <FieldGroup>
          {structuredNames &&
          ![draft.firstName, draft.lastName, draft.middleName].some(Boolean) &&
          draft.fullName ? (
            <Field>
              <FieldLabel htmlFor={`${id}-original-name`}>
                Имя в карточке
              </FieldLabel>
              <Input
                id={`${id}-original-name`}
                name="originalName"
                autoComplete="off"
                value={draft.fullName}
                readOnly
              />
            </Field>
          ) : null}
          <ClientNameFields
            id={id}
            fields={nameFields}
            value={draft}
            editableFields={editableFields}
            disabled={locked}
            invalidField={status.errorField}
            onChange={onChange}
          />
          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field
              data-invalid={status.errorField === "birthDate" || undefined}
              data-disabled={
                locked || !editableFields.includes("birthDate") || undefined
              }
            >
              <FieldLabel htmlFor={`${id}-birth-date`}>
                Дата рождения
              </FieldLabel>
              <BirthDatePicker
                id={`${id}-birth-date`}
                name="birthDate"
                value={draft.birthDate}
                aria-invalid={status.errorField === "birthDate" || undefined}
                aria-describedby={
                  status.errorField === "birthDate" ? `${id}-error` : undefined
                }
                disabled={locked}
                readOnly={!editableFields.includes("birthDate")}
                onChange={(value) => onChange("birthDate", value)}
              />
            </Field>
            <Field
              data-invalid={
                status.errorField === "personalDiscount" || undefined
              }
              data-disabled={
                locked ||
                !editableFields.includes("personalDiscountBps") ||
                undefined
              }
            >
              <FieldLabel htmlFor={`${id}-discount`}>
                Личная скидка, %
              </FieldLabel>
              <Input
                id={`${id}-discount`}
                name="personalDiscount"
                inputMode="decimal"
                autoComplete="off"
                value={draft.personalDiscount}
                aria-invalid={
                  status.errorField === "personalDiscount" || undefined
                }
                aria-describedby={
                  status.errorField === "personalDiscount"
                    ? `${id}-error`
                    : undefined
                }
                disabled={locked}
                readOnly={!editableFields.includes("personalDiscountBps")}
                onChange={(event) =>
                  onChange("personalDiscount", event.target.value)
                }
              />
            </Field>
          </FieldGroup>
          {responsibleControl ? (
            <Field
              data-profile-field="responsibleEmployeeId"
              data-invalid={
                status.errorField === "responsibleEmployeeId" || undefined
              }
            >
              {responsibleControl}
            </Field>
          ) : null}
          {editableFields.includes("phone") ? (
            <Field
              data-profile-field="phone"
              data-invalid={status.errorField === "phone" || undefined}
            >
              <FieldLabel htmlFor={`${id}-phone`}>Номер телефона</FieldLabel>
              <Input
                id={`${id}-phone`}
                name="phone"
                type="tel"
                autoComplete="tel"
                maxLength={64}
                value={draft.phone ?? ""}
                disabled={locked}
                aria-invalid={status.errorField === "phone" || undefined}
                onChange={(event) => onChange("phone", event.target.value)}
              />
              {status.errorField === "phone" ? (
                <FieldError>{status.error}</FieldError>
              ) : null}
            </Field>
          ) : null}
          {phoneMatch}
          {activeContacts.length ? (
            <FieldGroup>
              {activeContacts.map((contact) => (
                <Field key={contact.recordID}>
                  <FieldLabel htmlFor={`${id}-contact-${contact.recordID}`}>
                    {contact.kind === "phone"
                      ? "Телефон"
                      : contact.kind === "email"
                        ? "Эл. почта"
                        : "Мессенджер"}
                  </FieldLabel>
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      id={`${id}-contact-${contact.recordID}`}
                      name={`contact-${contact.recordID}`}
                      type={
                        contact.kind === "phone"
                          ? "tel"
                          : contact.kind === "email"
                            ? "email"
                            : "text"
                      }
                      autoComplete="off"
                      spellCheck={false}
                      readOnly
                      value={
                        contact.kind === "messenger"
                          ? messengerContactChannel(contact)
                          : String(
                              contact.raw_value ??
                                contact.normalized_value ??
                                contact.value ??
                                "",
                            )
                      }
                    />
                    {contact.kind === "phone" && onPhoneEdit ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        aria-label="Изменить телефон"
                        onClick={() => onPhoneEdit(contact)}
                      >
                        <Pencil aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </Field>
              ))}
            </FieldGroup>
          ) : null}
        </FieldGroup>
      </form>
    </ClientProfileColumns>
  );
}

export function ClientProfileAdditional({
  client,
  omit = [],
}: {
  client: RecordData;
  omit?: readonly string[];
}) {
  const { schema } = useWorkspace();
  const fields =
    schema.modules
      .find((module) => module.handle === "clients")
      ?.fields.filter(
        (field) =>
          !omit.includes(field.name) &&
          ["responsible_employee_id", "first_source_id", "active"].includes(
            field.name,
          ),
      ) ?? [];
  if (!fields.length) return null;
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label="Дополнительные данные клиента"
    >
      <h3 className="font-semibold">Дополнительно</h3>
      <dl className="flex min-w-0 flex-col gap-4">
        {fields.map((field) => (
          <div key={field.name} className="flex min-w-0 flex-col gap-1">
            <dt className="text-sm text-muted-foreground">{field.label}</dt>
            <dd className="min-w-0 text-sm wrap-anywhere">
              <RecordValue field={field} value={client[field.name]} />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function messengerContactChannel(contact: RecordData) {
  const code = String(
    contact.channel_code ?? contact.channel ?? "",
  ).toLowerCase();
  return (
    (
      {
        telegram: "Telegram",
        whatsapp: "WhatsApp",
        viber: "Viber",
        sms: "SMS",
        instagram: "Instagram",
      } as Record<string, string>
    )[code] ?? "Мессенджер"
  );
}
