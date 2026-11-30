"use client";

import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export const clientNameFields = {
  fullName: ["ФИО", "name"],
  lastName: ["Фамилия", "family-name"],
  firstName: ["Имя", "given-name"],
  middleName: ["Отчество", "additional-name"],
} as const;
export type ClientNameField = keyof typeof clientNameFields;

/** Shared controlled controls; the surrounding WF-01 session owns authorization and writes. */
export function ClientNameFields({
  id,
  fields,
  value,
  onChange,
  editableFields,
  disabled,
  invalidField,
  errors = {},
}: {
  id: string;
  fields: readonly ClientNameField[];
  value: Record<ClientNameField, string>;
  onChange: (field: ClientNameField, value: string) => void;
  editableFields: readonly string[];
  disabled?: boolean;
  invalidField?: string;
  errors?: Record<string, string>;
}) {
  return fields.map((field) => {
    const [label, autoComplete] = clientNameFields[field];
    const invalid = invalidField === field || Boolean(errors[field]);
    return (
      <Field
        key={field}
        data-invalid={invalid || undefined}
        data-disabled={disabled || !editableFields.includes(field) || undefined}
      >
        <FieldLabel htmlFor={`${id}-${field}`}>{label}</FieldLabel>
        <Input
          id={`${id}-${field}`}
          name={field}
          autoComplete={autoComplete}
          value={value[field]}
          aria-invalid={invalid || undefined}
          aria-describedby={
            invalid
              ? `${id}-error${errors[field] ? `-${field}` : ""}`
              : undefined
          }
          maxLength={field === "fullName" ? undefined : 120}
          disabled={disabled}
          readOnly={!editableFields.includes(field)}
          onChange={(event) => onChange(field, event.target.value)}
        />
        {errors[field] ? (
          <FieldError id={`${id}-error-${field}`}>{errors[field]}</FieldError>
        ) : null}
      </Field>
    );
  });
}

export function ClientNoteField({
  id,
  value,
  onChange,
  disabled,
  readOnly,
  form,
  error,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  form?: string;
  error?: string;
}) {
  return (
    <FieldGroup>
      <Field
        data-disabled={disabled || readOnly || undefined}
        data-invalid={Boolean(error) || undefined}
      >
        <FieldLabel htmlFor={`${id}-note`}>Комментарий к клиенту</FieldLabel>
        <Textarea
          id={`${id}-note`}
          name="note"
          form={form}
          autoComplete="off"
          value={value}
          className="min-h-44 resize-y"
          disabled={disabled}
          readOnly={readOnly}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? `${id}-note-error` : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        {error ? (
          <FieldError id={`${id}-note-error`}>{error}</FieldError>
        ) : null}
      </Field>
    </FieldGroup>
  );
}
