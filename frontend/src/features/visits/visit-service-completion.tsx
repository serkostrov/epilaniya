"use client";
import { useLayoutEffect, useRef, useState } from "react";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { loadVisitPaymentContext } from "@/features/finance/visit-payment-context";
import { readIntent } from "@/features/commands/intent";
import type { ServiceCompletion } from "@/features/finance/visit-payment-context";
import type { RecordData } from "@/lib/types";
import { ServiceCompletionSession } from "./service-completion-session";

export function VisitServiceCompletion({
  record,
  disabled,
  onSaved,
  onOperationLock,
}: {
  record: RecordData;
  disabled: boolean;
  onSaved: (record: RecordData) => void;
  onOperationLock: (locked: boolean) => void;
}) {
  const { identity, networkId, branchId, branches, schema } = useWorkspace();
  const key = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.recordID,
    record.branch_id,
    record.client_id,
    record.employee_id,
    schema.actor,
    schema.permissions,
    schema.workflows,
  ]);
  return (
    <Scoped
      key={key}
      record={record}
      disabled={disabled}
      onSaved={onSaved}
      onOperationLock={onOperationLock}
      valid={
        record.network_id === networkId &&
        branches.some((b) => b.recordID === record.branch_id) &&
        (!branchId || branchId === record.branch_id)
      }
    />
  );
}
function Scoped({
  record,
  disabled,
  onSaved,
  onOperationLock,
  valid,
}: {
  record: RecordData;
  disabled: boolean;
  onSaved: (record: RecordData) => void;
  onOperationLock: (locked: boolean) => void;
  valid: boolean;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const workflow = schema.workflows.find((w) => w.code === "WF-06");
  const canUse =
    valid && schema.permissions.actions.includes("WF-06") && Boolean(workflow);
  const data = useSWR(
    canUse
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
  const session = useRef<ServiceCompletionSession | null>(null),
    active = useRef(false),
    busy = useRef(false);
  const [ready, setReady] = useState(false),
    [unknown, setUnknown] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  useLayoutEffect(() => {
    active.current = true;
    busy.current = false;
    session.current = null;
    setPending(false);
    setError("");
    try {
      if (canUse && workflow) {
        session.current = new ServiceCompletionSession(
          {
            userId: identity.userId,
            networkId,
            branchId: String(record.branch_id),
            record,
          },
          workflow.inputSchema,
          sessionStorage,
        );
        const unresolved = session.current.intent?.state === "unknown";
        setUnknown(unresolved);
        onOperationLock(unresolved);
      } else {
        const stored = readIntent(sessionStorage, {
          userId: identity.userId,
          networkId,
          code: "WF-06",
        });
        const unresolved =
          stored?.state === "unknown" &&
          stored.request.mode === "complete_services";
        setUnknown(unresolved);
        onOperationLock(unresolved);
      }
      setReady(true);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось восстановить операцию",
      );
      try {
        const stored = readIntent(sessionStorage, {
          userId: identity.userId,
          networkId,
          code: "WF-06",
        });
        onOperationLock(
          stored?.state === "unknown" &&
            stored.request.mode === "complete_services",
        );
      } catch {
        onOperationLock(true);
      }
      setReady(true);
    }
    return () => {
      active.current = false;
      session.current?.stop();
      onOperationLock(false);
    };
  }, [record.revision]);
  async function submit() {
    const current = session.current;
    if (
      !active.current ||
      busy.current ||
      !current ||
      (!unknown &&
        (disabled ||
          !currentContext ||
          !data.data?.serviceCompletion?.canComplete))
    )
      return;
    busy.current = true;
    setPending(true);
    setError("");
    onOperationLock(true);
    const result = await current.submit(data.data?.serviceCompletion?.lines);
    if (!active.current || session.current !== current || "ignored" in result)
      return;
    busy.current = false;
    setPending(false);
    const unresolved = current.intent?.state === "unknown";
    setUnknown(unresolved);
    onOperationLock(unresolved);
    if ("record" in result && result.record) onSaved(result.record);
    else if ("error" in result) setError(result.error);
  }
  const completion = data.data?.serviceCompletion;
  const currentContext = data.data?.visitRevision === record.revision;
  if (!canUse && !unknown) return null;
  if (!canUse)
    return (
      <p role="alert" className="text-sm text-destructive">
        Нет права повторить незавершённое оказание услуг
      </p>
    );
  return (
    <VisitServiceCompletionView
      completion={completion}
      unknown={unknown}
      pending={pending}
      ready={ready}
      disabled={disabled || !session.current || !currentContext}
      error={error}
      loadError={Boolean(data.error)}
      onSubmit={() => void submit()}
    />
  );
}

export function VisitServiceCompletionView({
  completion,
  unknown,
  pending,
  ready,
  disabled,
  error,
  loadError,
  onSubmit,
}: {
  completion?: ServiceCompletion | null;
  unknown: boolean;
  pending: boolean;
  ready: boolean;
  disabled: boolean;
  error: string;
  loadError: boolean;
  onSubmit: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      {!completion?.completed && !unknown ? (
        <p className="min-h-5 text-sm empty:invisible">
          {completion?.blockedReason}
        </p>
      ) : null}
      {loadError && !unknown ? (
        <p role="alert" className="text-sm text-destructive">
          Не удалось загрузить состояние оказания
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {completion?.completed && !unknown ? (
        <span className="text-sm">Услуги оказаны</span>
      ) : (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          disabled={
            !ready ||
            pending ||
            (!unknown && (disabled || !completion?.canComplete))
          }
          onClick={onSubmit}
        >
          {unknown
            ? "Повторить оказание услуг"
            : pending
              ? "Оказываем услуги…"
              : "Оказать услуги"}
        </Button>
      )}
    </div>
  );
}
