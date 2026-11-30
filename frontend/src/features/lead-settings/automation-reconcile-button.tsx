"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { executeAction } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  type Intent,
} from "@/features/commands/intent";
import {
  automationReconcileIntentCode,
  objectValue,
  pendingAutomationIntent,
  validAutomationReconcileRequest,
} from "./automation-model";

export function AutomationReconcileButton({
  actionId,
  onChanged,
}: {
  actionId: string;
  onChanged: () => void;
}) {
  const workspace = useWorkspace();
  return (
    <ReconcileSession
      key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}:${actionId}`}
      actionId={actionId}
      onChanged={onChanged}
    />
  );
}

function ReconcileSession({
  actionId,
  onChanged,
}: {
  actionId: string;
  onChanged: () => void;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = {
    userId: identity.userId,
    networkId,
    code: automationReconcileIntentCode(branchId, actionId),
  };
  const [intent, setIntent] = useState<Intent | null>(null);
  const [ready, setReady] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  const sending = useRef(false);
  const canResume = schema.permissions.actions.includes("WF-15");
  useEffect(() => {
    alive.current = true;
    try {
      setIntent(
        readIntent(sessionStorage, scope, (request) =>
          validAutomationReconcileRequest(request, actionId),
        ),
      );
      setReady(true);
    } catch (failure) {
      setBlocked(true);
      setError(
        failure instanceof Error
          ? failure.message
          : "Безопасный повтор недоступен.",
      );
    }
    return () => {
      alive.current = false;
    };
    // Session is keyed by all command context, including the exact scheduled action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function resume() {
    if (!canResume || !ready || blocked || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    let operation: Intent | null = null;
    try {
      operation = prepareIntent(
        scope,
        intent?.state === "unknown"
          ? intent.request
          : { networkId, mode: "automation_reconcile", actionId },
        pendingAutomationIntent(intent),
      );
      if (!validAutomationReconcileRequest(operation.request, actionId))
        throw new Error(
          "Сохранённая операция относится к другому запуску. Проверьте журнал.",
        );
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const result = await executeAction(
        "WF-15",
        operation.request,
        operation.key,
      );
      if (
        !result.ok ||
        objectValue(result.result?.action).recordID !== actionId
      )
        throw new Error(
          "Сервер не подтвердил продолжение запуска. Повторите исходный запрос.",
        );
      clearIntent(sessionStorage, scope);
      if (alive.current) {
        setIntent(null);
        onChanged();
      }
    } catch (failure) {
      if (operation && !unknownOutcome(failure)) {
        const rejected = { ...operation, state: "rejected" as const };
        try {
          persistIntent(sessionStorage, rejected);
          if (alive.current) setIntent(rejected);
        } catch {
          if (alive.current) setBlocked(true);
        }
      }
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось продолжить запуск.",
        );
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  if (!canResume) return null;
  return (
    <div className="flex max-w-80 flex-col items-start gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy || !ready || blocked}
        onClick={() => void resume()}
      >
        {busy ? (
          <LoaderCircle
            aria-hidden
            data-icon="inline-start"
            className="motion-safe:animate-spin"
          />
        ) : null}
        {busy
          ? "Проверяем…"
          : intent?.state === "unknown"
            ? "Повторить исходный запрос"
            : "Продолжить после сверки"}
      </Button>
      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {intent?.state === "unknown" && !busy ? (
        <span role="status" className="text-xs text-muted-foreground">
          Итог неизвестен. Повтор сохранит этот запуск и ключ операции.
        </span>
      ) : null}
    </div>
  );
}
