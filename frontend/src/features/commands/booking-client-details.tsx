"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Input } from "@/components/ui/input";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  bookingClientFields,
  bookingClientFieldValue,
  bookingClientSearchScope,
  bookingClientSelectionDraft,
  bookingClientStoredName,
  loadBookingClient,
} from "./booking-clients-model";

type Props = {
  clientId: string;
  branchId: string;
  contextKey?: string;
};

/** Selected-client details are presentation only; they never edit a WF-01 draft. */
export function BookingClientDetails({
  clientId,
  branchId,
  contextKey,
}: Props) {
  const { identity, schema, networkId } = useWorkspace();
  const scope = bookingClientSearchScope({
    userId: identity.userId,
    actorId: schema.actor.id,
    networkId,
    branchId,
    contextKey: JSON.stringify([contextKey, schema.actor, schema.permissions]),
  });
  if (!clientId) return null;
  return (
    <ScopedBookingClientDetails
      key={JSON.stringify([scope, clientId])}
      clientId={clientId}
      networkId={networkId}
    />
  );
}

function ScopedBookingClientDetails({
  clientId,
  networkId,
}: {
  clientId: string;
  networkId: string;
}) {
  const id = useId();
  const [loaded, setLoaded] =
    useState<Awaited<ReturnType<typeof loadBookingClient>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const read = <T,>(path: string) =>
      api<T>(path, { signal: controller.signal });
    void loadBookingClient(networkId, clientId, read).then(
      (result) => {
        if (current && !controller.signal.aborted) setLoaded(result);
      },
      () => {
        if (current && !controller.signal.aborted) setError(true);
      },
    );
    return () => {
      current = false;
      controller.abort();
    };
  }, [clientId, networkId]);
  const draft = loaded
    ? bookingClientSelectionDraft({}, loaded.client, loaded.contacts)
    : {};
  const storedName = loaded ? bookingClientStoredName(loaded.client) : "";
  const contactValue = (kind: "phone" | "email") =>
    loaded
      ? [...loaded.contacts]
          .sort(
            (a, b) =>
              Number(b.is_primary === true) - Number(a.is_primary === true),
          )
          .filter((contact) => contact.kind === kind)
          .map((contact) =>
            String(contact.raw_value ?? contact.normalized_value ?? ""),
          )
          .filter(Boolean)
          .join("; ")
      : "";
  return (
    <FieldGroup className="gap-4" aria-busy={!loaded && !error}>
      {storedName ? (
        <Field>
          <FieldLabel htmlFor={`${id}-full-name`}>ФИО</FieldLabel>
          <Input id={`${id}-full-name`} value={storedName} readOnly />
        </Field>
      ) : null}
      {bookingClientFields.map(({ name, label }) => (
        <Field key={name}>
          <FieldLabel htmlFor={`${id}-${name}`}>{label}</FieldLabel>
          <Input
            id={`${id}-${name}`}
            value={
              name === "phone" || name === "email"
                ? contactValue(name)
                : bookingClientFieldValue(draft, name)
            }
            readOnly
            autoComplete="off"
          />
        </Field>
      ))}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          Не удалось прочитать клиента
        </p>
      ) : !loaded ? (
        <p role="status" className="text-sm text-muted-foreground">
          Читаем клиента…
        </p>
      ) : null}
    </FieldGroup>
  );
}
