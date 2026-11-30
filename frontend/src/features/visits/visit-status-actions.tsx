"use client";
import useSWR from "swr";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  VisitStatusSession,
  statusRequest,
  type VisitStatusChoice,
} from "./status-session";
import { Button } from "@/components/ui/button";
import { api, recordPath } from "@/lib/api";
import { VisitStatusButtons } from "./visit-status-buttons";
import type { RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { visitAttendanceChoices } from "./visit-status";
import { visitEditWorkflow } from "./edit-model";

export type VisitStatusSelection = VisitStatusChoice;
type Props = {
  record: RecordData;
  onSaved: (record: RecordData, attendanceOnly?: boolean) => void;
  canChangeStatus: boolean;
  onOperationLock?: (locked: boolean) => void;
};
export function VisitStatusActions(props: Props) {
  const { identity, networkId, branchId, branches, schema } = useWorkspace();
  return (
    <ScopedVisitStatusActions
      key={JSON.stringify([
        identity.userId,
        networkId,
        branchId,
        props.record.recordID,
        props.record.branch_id,
        branches.map((row) => row.recordID),
        schema.actor,
        schema.permissions,
        schema.workflows,
      ])}
      {...props}
    />
  );
}
export function useVisitStatusCatalog(record: RecordData) {
  const { identity, networkId, branchId, branches, schema } = useWorkspace();
  const readable = (handle: string) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle));
  const valid =
    record.module === "visits" &&
    record.network_id === networkId &&
    branches.some((branch) => branch.recordID === record.branch_id) &&
    (!branchId || branchId === record.branch_id);
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.recordID,
    record.branch_id,
    schema.actor,
    schema.permissions,
  ]);
  const read = async (path: string, module: string) => {
    const page = await api<RecordPage>(path);
    if (
      !Array.isArray(page.records) ||
      page.records.some(
        (row) => row.module !== module || row.network_id !== networkId,
      )
    )
      throw new Error("Не удалось подтвердить статусы записи");
    return page;
  };
  const states = useSWR(
    valid && readable("lifecycle_states")
      ? ["visit-status-choices", scope]
      : null,
    () =>
      read(
        recordPath("lifecycle_states", networkId, {
          "filter.entity_kind": "visit",
          limit: 500,
        }),
        "lifecycle_states",
      ),
    { keepPreviousData: false },
  );
  return { states, valid, readable };
}
function ScopedVisitStatusActions({
  record,
  onSaved,
  canChangeStatus,
  onOperationLock,
}: Props) {
  const { identity, networkId, schema } = useWorkspace();
  const { states, valid, readable } = useVisitStatusCatalog(record);
  const available = visitAttendanceChoices(states.data?.records ?? []);
  const code = "WF-06";
  const workflow = schema.workflows.find((item) => item.code === code);
  const session = useRef<VisitStatusSession | undefined>(undefined);
  const active = useRef(false);
  const busy = useRef(false);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false),
    [unknown, setUnknown] = useState(false),
    [conflict, setConflict] = useState(false),
    [error, setError] = useState(""),
    [storageError, setStorageError] = useState("");
  useLayoutEffect(() => {
    active.current = true;
    busy.current = false;
    session.current = undefined;
    setReady(false);
    setPending(false);
    setUnknown(false);
    setConflict(false);
    setError("");
    setStorageError("");
    let current: VisitStatusSession | undefined;
    try {
      if (valid && workflow && schema.permissions.actions.includes(code)) {
        current = new VisitStatusSession(
          {
            userId: identity.userId,
            networkId,
            branchId: String(record.branch_id),
            record,
          },
          code,
          workflow.inputSchema,
          sessionStorage,
          undefined,
          undefined,
          { "WF-05": visitEditWorkflow(schema)?.inputSchema },
        );
        session.current = current;
        setReady(true);
        setUnknown(current.intent?.state === "unknown");
      }
    } catch (failure) {
      setStorageError(
        failure instanceof Error
          ? failure.message
          : "Не удалось восстановить операцию статуса",
      );
    }
    return () => {
      active.current = false;
      current?.stop();
    };
    // The parent remounts when identity, scope, permissions or contracts change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.revision]);
  const locked =
    !ready || pending || unknown || conflict || Boolean(storageError);
  useEffect(() => {
    onOperationLock?.(pending || unknown);
    return () => onOperationLock?.(false);
  }, [pending, unknown, onOperationLock]);
  async function submit(choice?: VisitStatusChoice) {
    const current = session.current;
    if (!active.current || busy.current || !current || storageError || conflict)
      return;
    const request =
      current.intent?.state === "unknown"
        ? current.intent.request
        : choice
          ? statusRequest(
              {
                userId: identity.userId,
                networkId,
                branchId: String(record.branch_id),
                record,
              },
              choice,
            )
          : undefined;
    if (!request) return;
    busy.current = true;
    setPending(true);
    setError("");
    const result = await current.submit(request);
    if (!active.current || session.current !== current || "ignored" in result)
      return;
    busy.current = false;
    setPending(false);
    setUnknown(current.intent?.state === "unknown");
    if ("record" in result) {
      onSaved(result.record, result.record.revision === record.revision + 1);
    } else {
      setError(result.error);
      setConflict(result.conflict);
    }
  }
  function select(choice: VisitStatusChoice) {
    if (locked || busy.current) return;
    void submit(choice);
  }
  if (!valid || !readable("lifecycle_states")) return null;
  const failed = states.error;
  const loading = !states.data;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Статус записи">
      {failed ? (
        <>
          <p role="alert" className="text-sm text-destructive">
            Не удалось загрузить статусы
          </p>
          <Button
            variant="outline"
            onClick={() => {
              void states.mutate();
            }}
          >
            Повторить загрузку статусов
          </Button>
        </>
      ) : loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          Загружаем статусы…
        </p>
      ) : (
        <VisitStatusButtons
          choices={available}
          selected={String(record.state_id ?? "")}
          disabled={!canChangeStatus || locked || !session.current}
          onSelect={(stateId) => {
            const state = available.find((item) => item.stateId === stateId);
            if (state && stateId !== record.state_id)
              select({
                stateId,
                actionCode: "",
                label: state.label,
                requiresReason: false,
                workflow: code,
                mode: "attendance",
              });
          }}
        />
      )}
      {storageError || error ? (
        <p role="alert" className="text-sm text-destructive">
          {storageError || error}
        </p>
      ) : null}
      {pending ? (
        <p role="status" className="sr-only">
          Меняем статус…
        </p>
      ) : null}
      {unknown ? (
        <Button
          type="button"
          variant="outline"
          disabled={pending || Boolean(storageError)}
          onClick={() => void submit()}
        >
          Повторить исходное изменение статуса
        </Button>
      ) : null}
      {conflict ? (
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={async () => {
            if (busy.current) return;
            busy.current = true;
            setPending(true);
            try {
              const fresh = await api<RecordData>(
                `/v1/records/visits/${record.recordID}?networkId=${networkId}`,
              );
              if (!active.current) return;
              if (
                fresh.module !== "visits" ||
                fresh.recordID !== record.recordID ||
                fresh.network_id !== networkId ||
                fresh.branch_id !== record.branch_id ||
                !Number.isSafeInteger(fresh.revision) ||
                fresh.revision < record.revision
              )
                throw new Error("Не удалось подтвердить актуальную запись");
              setConflict(false);
              setError("");
              onSaved(fresh);
            } catch (failure) {
              if (active.current)
                setError(
                  failure instanceof Error
                    ? failure.message
                    : "Не удалось загрузить запись",
                );
            } finally {
              if (active.current) {
                busy.current = false;
                setPending(false);
              }
            }
          }}
        >
          Загрузить актуальную запись
        </Button>
      ) : null}
    </section>
  );
}
