"use client";

import type { ReactNode } from "react";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Temporal } from "@js-temporal/polyfill";
import { DatePicker, TimePicker } from "@/components/shared/date-time-picker";
import {
  bookingDisplayMinutes,
  bookingEndFromTime,
} from "./booking-time-model";

/** Creation and editing share the same three-column form sections. */
export function BookingFormFields({
  schedule,
  services,
  client,
}: {
  schedule: ReactNode;
  services: ReactNode;
  client: ReactNode;
}) {
  return (
    <FieldGroup className="contents">
      <section
        aria-label="Время и сотрудник"
        className="min-w-0 rounded-xl bg-muted/60 p-4"
      >
        <FieldGroup className="gap-4">{schedule}</FieldGroup>
      </section>
      <section
        aria-label="Выбор услуг"
        className="min-w-0 rounded-xl border bg-card p-4"
      >
        <FieldGroup className="gap-4">{services}</FieldGroup>
      </section>
      <section
        aria-label="Клиент записи"
        className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4"
      >
        {client}
      </section>
    </FieldGroup>
  );
}

export function BookingTimeFields({
  id,
  startsAt,
  endsAt,
  onStartChange,
  onEndChange,
  timeZone,
  disabled,
  endReadOnly,
  required = true,
  errors = {},
}: {
  id: string;
  startsAt: string;
  endsAt: string;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  timeZone: string;
  disabled?: boolean;
  endReadOnly?: boolean;
  required?: boolean;
  errors?: Record<string, string>;
}) {
  const [startDate = "", startTime = ""] = startsAt.split("T");
  const [endDate = "", endTime = ""] = endsAt.split("T");
  const minutes = bookingDisplayMinutes(startsAt, endsAt, timeZone);
  return (
    <>
      <Field data-invalid={Boolean(errors.startsAt)}>
        <FieldLabel htmlFor={`${id}-date`}>
          Дата{required ? " *" : ""}
        </FieldLabel>
        <DatePicker
          id={`${id}-date`}
          value={startDate}
          timeZone={timeZone}
          required={required}
          disabled={disabled}
          aria-invalid={Boolean(errors.startsAt)}
          onChange={(date) =>
            onStartChange(date ? `${date}T${startTime || "09:00"}` : "")
          }
        />
        {errors.startsAt ? <FieldError>{errors.startsAt}</FieldError> : null}
      </Field>
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">Время и длительность</p>
        <div className="grid grid-cols-2 gap-2">
          <Field>
            <FieldLabel htmlFor={`${id}-startsAt`}>
              Начало{required ? " *" : ""}
            </FieldLabel>
            <TimePicker
              id={`${id}-startsAt`}
              value={startTime.slice(0, 5)}
              precision="minute"
              timeZone={timeZone}
              required={required}
              disabled={disabled}
              aria-invalid={Boolean(errors.startsAt)}
              onChange={(time) =>
                onStartChange(
                  time
                    ? `${startDate || Temporal.Now.plainDateISO(timeZone).toString()}T${time}`
                    : "",
                )
              }
            />
          </Field>
          <Field data-invalid={Boolean(errors.endsAt)}>
            <FieldLabel htmlFor={`${id}-endsAt`}>Окончание</FieldLabel>
            <TimePicker
              id={`${id}-endsAt`}
              value={endTime.slice(0, 5)}
              precision="minute"
              timeZone={timeZone}
              disabled={disabled}
              readOnly={endReadOnly}
              aria-invalid={Boolean(errors.endsAt)}
              onChange={(time) => {
                onEndChange(bookingEndFromTime(startsAt, time));
              }}
            />
          </Field>
        </div>
        {endDate && startDate && endDate !== startDate ? (
          <p className="text-xs text-muted-foreground">Окончание: {endDate}</p>
        ) : null}
        <p className="text-sm text-muted-foreground">
          Длительность: {minutes === undefined ? "—" : `${minutes} мин`}
        </p>
        {errors.endsAt ? <FieldError>{errors.endsAt}</FieldError> : null}
      </div>
    </>
  );
}
