"use client";
import { useId, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  canReadVisitLeads,
  strictLeadId,
  VisitLeadSelection,
} from "./lead-model";

type Props = {
  branchId: string;
  clientId: string;
  value: string;
  disabled: boolean;
  invalid?: boolean;
  onChange: (leadId: string) => void;
};
export function VisitLeadField(props: Props) {
  const { identity, networkId, schema } = useWorkspace();
  if (!canReadVisitLeads(schema)) return null;
  return (
    <ScopedVisitLeadField
      key={JSON.stringify([
        identity.userId,
        networkId,
        props.branchId,
        props.clientId,
        schema.actor,
        schema.permissions,
      ])}
      {...props}
      networkId={networkId}
    />
  );
}
function ScopedVisitLeadField({
  networkId,
  branchId,
  clientId,
  value,
  disabled,
  invalid,
  onChange,
}: Props & { networkId: string }) {
  const id = useId(),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const session = useRef<VisitLeadSelection | null>(null),
    active = useRef(false),
    live = useRef({ disabled });
  live.current = { disabled };
  useLayoutEffect(() => {
    active.current = true;
    const current = new VisitLeadSelection(networkId, branchId, clientId);
    session.current = current;
    return () => {
      active.current = false;
      current.stop();
    };
    // The wrapper and owning visit editor remount for the complete selection context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const blocked =
    disabled || pending || !strictLeadId(clientId) || !strictLeadId(branchId);
  async function choose(leadId: string) {
    if (blocked) return;
    if (!leadId) {
      setError("");
      onChange("");
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = await session.current!.choose(leadId);
      if (active.current && !live.current.disabled && !("ignored" in result))
        onChange(result.record.recordID);
    } catch (failure) {
      if (active.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось выбрать сделку",
        );
    } finally {
      if (active.current) setPending(false);
    }
  }
  return (
    <Field data-invalid={invalid || Boolean(error)}>
      <FieldLabel htmlFor={id}>Сделка</FieldLabel>
      <ReferencePicker
        id={id}
        module="leads"
        label="Сделка"
        value={value}
        disabled={blocked}
        invalid={invalid}
        filters={{ "filter.client_id": clientId }}
        onChange={(id) => void choose(id)}
      />
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}
export function VisitLeadLink({ leadId }: { leadId: unknown }) {
  const { schema } = useWorkspace();
  if (!strictLeadId(leadId)) return <>—</>;
  if (!canReadVisitLeads(schema)) return <>Недоступно</>;
  return (
    <Link
      className="underline underline-offset-4"
      aria-label="Открыть сделку"
      href={`/leads?leadId=${leadId}`}
    >
      №{leadId}
    </Link>
  );
}
