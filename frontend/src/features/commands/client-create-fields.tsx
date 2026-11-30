"use client";

import { useId, type ReactNode } from "react";
import { UserRound } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  ClientWorkspaceLayout,
  ClientProfileColumns,
} from "@/features/pages/client-card-layout";
import {
  ClientNameFields,
  ClientNoteField,
  type ClientNameField,
} from "@/features/pages/client-profile-fields";
import type { Draft, FieldErrors } from "./schema-model";
import {
  changeClientCreateContact,
  clientCreateContacts,
  clientCreateName,
  defaultClientCreateFields,
  needsFullClientContacts,
} from "./client-create-model";

export type ClientCreateFieldsProps = {
  value: Draft;
  onChange: (value: Draft) => void;
  errors: FieldErrors;
  disabled?: boolean;
  /** Pass authorized visible property names from the effective WF-01 input schema. */
  fieldNames?: readonly string[];
  /** Return the existing SchemaField for additional authorized fields. */
  renderField?: (name: string) => ReactNode;
};

/** Presentation only: remains inside the caller's generic command form and intent. */
export function ClientCreateFields({
  value,
  onChange,
  errors,
  disabled,
  fieldNames = defaultClientCreateFields,
  renderField,
}: ClientCreateFieldsProps) {
  const id = useId();
  const structured = ["lastName", "firstName", "middleName"].some((name) =>
    fieldNames.includes(name),
  );
  const names = (
    structured ? ["lastName", "firstName", "middleName"] : ["fullName"]
  ).filter((name) => fieldNames.includes(name)) as ClientNameField[];
  const contacts = clientCreateContacts(value);
  const handled = new Set([
    ...names,
    "fullName",
    "contacts",
    "note",
    "clientId",
    "mode",
  ]);
  const center = [
    "birthDate",
    "personalDiscountBps",
    "responsibleEmployeeId",
  ].filter((name) => fieldNames.includes(name));
  center.forEach((name) => handled.add(name));
  const extra = fieldNames.filter((name) => !handled.has(name));
  const contactField = (kind: "phone" | "email", label: string) => {
    const index = contacts.findIndex((contact) => contact.kind === kind);
    const path = `contacts.${index >= 0 ? index : contacts.length}.value`;
    const error = errors[path] ?? errors[`contacts.${index}.kind`];
    return (
      <Field
        key={kind}
        data-invalid={Boolean(error) || undefined}
        data-disabled={disabled || undefined}
      >
        <FieldLabel htmlFor={`${id}-${kind}`}>{label}</FieldLabel>
        <Input
          id={`${id}-${kind}`}
          name={kind}
          type={kind === "phone" ? "tel" : "email"}
          autoComplete={kind === "phone" ? "tel" : "email"}
          value={String(index >= 0 ? (contacts[index].value ?? "") : "")}
          disabled={disabled}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? `${id}-${kind}-error` : undefined}
          onChange={(event) =>
            onChange(changeClientCreateContact(value, kind, event.target.value))
          }
        />
        {error ? (
          <FieldError id={`${id}-${kind}-error`}>{error}</FieldError>
        ) : null}
      </Field>
    );
  };
  return (
    <ClientWorkspaceLayout
      sidebar={
        <Card size="sm">
          <CardHeader>
            <div className="flex min-w-0 items-center gap-3">
              <Avatar className="size-11 shrink-0">
                <AvatarFallback>
                  <UserRound aria-hidden="true" />
                </AvatarFallback>
              </Avatar>
              <CardTitle className="min-w-0">
                <h3 className="wrap-anywhere">{clientCreateName(value)}</h3>
              </CardTitle>
            </div>
          </CardHeader>
          {contacts.some((contact) => contact.value) ? (
            <CardContent className="flex min-w-0 flex-col gap-2">
              {contacts
                .filter((contact) => contact.value)
                .map((contact, index) => (
                  <span key={index} className="wrap-anywhere text-sm">
                    {String(contact.value)}
                  </span>
                ))}
            </CardContent>
          ) : null}
        </Card>
      }
    >
      <ClientProfileColumns
        additional={
          <>
            {fieldNames.includes("note") ? (
              <ClientNoteField
                id={id}
                value={String(value.note ?? "")}
                onChange={(note) => onChange({ ...value, note })}
                disabled={disabled}
                error={errors.note}
              />
            ) : null}
            {extra.length && renderField ? (
              <section
                aria-label="Дополнительные данные клиента"
                className="flex min-w-0 flex-col gap-3"
              >
                <h3 className="font-semibold">Дополнительно</h3>
                <FieldGroup>
                  {extra.map((name) => (
                    <div key={name}>{renderField(name)}</div>
                  ))}
                </FieldGroup>
              </section>
            ) : null}
          </>
        }
      >
        <FieldGroup>
          {structured &&
          value.fullName &&
          !names.some((name) => value[name]) ? (
            <Field>
              <FieldLabel htmlFor={`${id}-original-name`}>
                Имя в карточке
              </FieldLabel>
              <Input
                id={`${id}-original-name`}
                value={String(value.fullName)}
                readOnly
              />
            </Field>
          ) : null}
          <ClientNameFields
            id={id}
            fields={names}
            value={{
              fullName: String(value.fullName ?? ""),
              lastName: String(value.lastName ?? ""),
              firstName: String(value.firstName ?? ""),
              middleName: String(value.middleName ?? ""),
            }}
            onChange={(name, next) => onChange({ ...value, [name]: next })}
            editableFields={fieldNames}
            disabled={disabled}
            errors={errors}
          />
          {fieldNames.includes("contacts") ? (
            <FieldGroup>
              {needsFullClientContacts(value) && renderField ? (
                renderField("contacts")
              ) : (
                <>
                  {contactField("phone", "Телефон")}
                  {contactField("email", "Эл. почта")}
                </>
              )}
              {errors.contacts ? (
                <FieldError>{errors.contacts}</FieldError>
              ) : null}
            </FieldGroup>
          ) : null}
          {renderField
            ? center.map((name) => <div key={name}>{renderField(name)}</div>)
            : null}
        </FieldGroup>
      </ClientProfileColumns>
    </ClientWorkspaceLayout>
  );
}
