"use client";

import type { ReactNode } from "react";
import useSWR from "swr";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  loadVisitPaymentContext,
  procedureCoverageLabel,
} from "@/features/finance/visit-payment-context";
import type { RecordData } from "@/lib/types";

export function VisitPaymentState({
  record,
  monetaryState,
}: {
  record: RecordData;
  monetaryState: ReactNode;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const canRead = ["WF-05", "WF-06"].every((code) =>
    schema.permissions.actions.includes(code),
  );
  const context = useSWR(
    canRead
      ? [
          "visit-payment-context",
          identity.userId,
          networkId,
          branchId,
          record.recordID,
          record.revision,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () => loadVisitPaymentContext(record, networkId, identity.userId),
    { keepPreviousData: true },
  );
  const label = procedureCoverageLabel(
    context.data?.clientId === record.client_id &&
      context.data?.visitId === record.recordID &&
      context.data?.networkId === networkId &&
      context.data?.branchId === record.branch_id &&
      context.data?.actorId === identity.userId
      ? context.data
      : undefined,
  );
  return (
    <span className="flex flex-wrap items-center justify-end gap-2 text-sm">
      {label === "Услуги списаны с абонемента" ? (
        <span>{label}</span>
      ) : (
        <>
          <span>{monetaryState}</span>
          {label ? <span>{label}</span> : null}
        </>
      )}
    </span>
  );
}
