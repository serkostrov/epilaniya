"use client";

import { DateTimePicker } from "@/components/shared/date-time-picker";

import { useId } from "react";
import { LoaderCircle } from "lucide-react";
import type { RecordData } from "@/lib/types";
import { formFieldGrid } from "@/components/shared/form-sheet";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  sourceLegacyValues,
  type CorrectionDraft,
  type CorrectionErrors,
  type CorrectionField,
} from "./legacy-visit-correction";

export function LegacyVisitCorrectionForm({
  record,
  draft,
  errors,
  pending,
  blocked,
  onChange,
  onSubmit,
  onCancel,
}: {
  record: RecordData;
  draft: CorrectionDraft;
  errors: CorrectionErrors;
  pending: boolean;
  blocked: boolean;
  onChange: (draft: CorrectionDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const source = sourceLegacyValues(record);
  const change = (field: CorrectionField, value: string) =>
    onChange({
      ...draft,
      values: { ...draft.values, [field]: value },
      overridden: { ...draft.overridden, [field]: true },
    });
  const reset = (field: CorrectionField) =>
    onChange({
      ...draft,
      values: {
        ...draft.values,
        [field]:
          field === "serviceNames"
            ? source.serviceNames.join("\n")
            : source[field],
      },
      overridden: { ...draft.overridden, [field]: false },
    });
  const correctionField = (
    field: CorrectionField,
    label: string,
    description: string,
    control: React.ReactNode,
  ) => (
    <Field
      key={field}
      className={
        field === "serviceNames" || field === "note"
          ? "lg:col-span-2"
          : undefined
      }
      data-invalid={Boolean(errors[field])}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel htmlFor={`${id}-${field}`}>{label}</FieldLabel>
        {draft.overridden[field] ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            disabled={pending || blocked}
            onClick={() => reset(field)}
          >
            Отменить изменение
          </Button>
        ) : null}
      </div>
      {control}
      {errors[field] || description ? (
        <FieldDescription>{errors[field] ?? description}</FieldDescription>
      ) : null}
    </Field>
  );
  const textFields = [
    {
      field: "clientName",
      label: "Имя клиента",
    },
    {
      field: "employeeName",
      label: "Сотрудник",
    },
    {
      field: "status",
      label: "Статус",
    },
  ] as const;

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <FieldGroup className={formFieldGrid}>
        {correctionField(
          "startsAtLocal",
          "Начало в филиале",
          "",
          <DateTimePicker
            precision="second"
            id={`${id}-startsAtLocal`}
            value={draft.values.startsAtLocal}
            aria-invalid={Boolean(errors.startsAtLocal)}
            disabled={pending || blocked}
            onChange={(value) => change("startsAtLocal", value)}
          />,
        )}
        {textFields.map(({ field, label }) =>
          correctionField(
            field,
            label,
            "",
            <Input
              id={`${id}-${field}`}
              value={draft.values[field]}
              maxLength={240}
              aria-invalid={Boolean(errors[field])}
              disabled={pending || blocked}
              onChange={(event) => change(field, event.target.value)}
            />,
          ),
        )}
        {correctionField(
          "serviceNames",
          "Названия услуг",
          "По одному названию в строке.",
          <Textarea
            id={`${id}-serviceNames`}
            value={draft.values.serviceNames}
            rows={4}
            aria-invalid={Boolean(errors.serviceNames)}
            disabled={pending || blocked}
            onChange={(event) => change("serviceNames", event.target.value)}
          />,
        )}
        {correctionField(
          "note",
          "Заметка",
          "",
          <Textarea
            id={`${id}-note`}
            value={draft.values.note}
            rows={3}
            maxLength={4000}
            aria-invalid={Boolean(errors.note)}
            disabled={pending || blocked}
            onChange={(event) => change("note", event.target.value)}
          />,
        )}
        {correctionField(
          "clientId",
          "Карточка клиента",
          "",
          <ReferencePicker
            id={`${id}-clientId`}
            module="clients"
            value={draft.values.clientId}
            onChange={(value) => change("clientId", value)}
            label="Карточка клиента"
            invalid={Boolean(errors.clientId)}
            disabled={pending || blocked}
          />,
        )}
        <Field className="lg:col-span-2" data-invalid={Boolean(errors.reason)}>
          <FieldLabel htmlFor={`${id}-reason`}>Причина изменения</FieldLabel>
          <Textarea
            id={`${id}-reason`}
            value={draft.reason}
            rows={3}
            maxLength={1000}
            aria-invalid={Boolean(errors.reason)}
            disabled={pending || blocked}
            onChange={(event) =>
              onChange({ ...draft, reason: event.target.value })
            }
          />
          {errors.reason ? (
            <FieldDescription>{errors.reason}</FieldDescription>
          ) : null}
        </Field>
      </FieldGroup>
      {errors.form ? (
        <p role="alert" className="text-sm text-destructive">
          {errors.form}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onCancel}
        >
          Отмена
        </Button>
        <Button type="submit" disabled={pending || blocked}>
          {pending ? (
            <LoaderCircle data-icon="inline-start" className="animate-spin" />
          ) : null}
          Сохранить
        </Button>
      </div>
    </form>
  );
}
