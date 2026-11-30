"use client";

import useSWR from "swr";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { loadLeadVisits } from "./lead-visits-model";

/** Actual linked records, kept distinct from the lead's preferred time. */
export function LeadVisits({ lead }: { lead: RecordData }) {
  const { identity, networkId, branchId, branches, schema, timeZone } =
    useWorkspace();
  const canRead =
    schema.modules.some((module) => module.handle === "visits") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("visits"));
  const context = {
    networkId,
    leadId: String(lead.recordID),
    clientId: String(lead.client_id ?? ""),
    branchIds: branches.map((branch) => branch.recordID),
  };
  const allowed =
    canRead &&
    lead.network_id === networkId &&
    context.clientId &&
    context.branchIds.length > 0;
  const result = useSWR(
    allowed
      ? [
          "lead-visits",
          identity.userId,
          networkId,
          branchId,
          context.leadId,
          context.clientId,
          context.branchIds,
          lead.revision,
          JSON.stringify([schema.actor, schema.permissions]),
        ]
      : null,
    () => loadLeadVisits(context),
    { keepPreviousData: false },
  );
  return (
    <div className="grid grid-cols-1 gap-1">
      <dt className="text-sm text-muted-foreground">Записи</dt>
      <dd className="min-w-0 text-sm">
        {!allowed ? (
          "Визиты недоступны"
        ) : result.error ? (
          <button
            type="button"
            className="underline"
            onClick={() => void result.mutate()}
          >
            Не удалось загрузить записи. Повторить
          </button>
        ) : !result.data ? (
          "Загрузка…"
        ) : !result.data.length ? (
          "Нет связанных записей"
        ) : (
          <ul className="flex flex-col gap-1">
            {result.data.map((visit) => {
              const date = new Date(String(visit.starts_at ?? ""));
              const branch = branches.find(
                (branch) => branch.recordID === visit.branch_id,
              );
              return (
                <li key={visit.recordID}>
                  {Number.isFinite(date.getTime())
                    ? date.toLocaleString("ru-RU", {
                        timeZone: String(branch?.timezone ?? timeZone),
                        dateStyle: "short",
                        timeStyle: "short",
                      })
                    : "Время не указано"}
                  {branch?.name ? <> · {String(branch.name)}</> : null}
                  {visit.state_id ? (
                    <>
                      {" "}
                      ·{" "}
                      <ReferenceLabel
                        module="lifecycle_states"
                        value={String(visit.state_id)}
                      />
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </dd>
    </div>
  );
}
