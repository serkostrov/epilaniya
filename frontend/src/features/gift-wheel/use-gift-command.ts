"use client";
import { useEffect, useRef, useState } from "react";
import { executeAction } from "@/lib/api";
import {
  prepareIntent,
  persistIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { useWorkspace } from "@/features/workspace/workspace-provider";

export function useGiftCommand(
  code: "WF-24" | "WF-03",
  context: string,
  validate: (request: Record<string, unknown>) => boolean,
  refresh: () => Promise<unknown>,
) {
  const workspace = useWorkspace();
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: `${code}:${context}`,
  };
  const [intent, setIntent] = useState<Intent | null>(null);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  const sending = useRef(false);
  useEffect(() => {
    alive.current = true;
    try {
      setIntent(readIntent(sessionStorage, scope, validate));
      setReady(true);
    } catch (e) {
      setError((e as Error).message);
    }
    return () => {
      alive.current = false;
    };
    // The parent keys this session by actor, network and entity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function send(request: Record<string, unknown>) {
    if (
      !ready ||
      sending.current ||
      !validate(request) ||
      request.networkId !== scope.networkId
    )
      return;
    sending.current = true;
    setBusy(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | undefined;
    try {
      operation = prepareIntent(scope, request, intent);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const outcome = await executeAction(
        code,
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!outcome.ok) throw new Error("Сервер не подтвердил операцию");
      if (!alive.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true))
        throw new Error("Состояние операции изменилось. Обновите страницу.");
      setIntent(null);
      await refresh();
    } catch (e) {
      if (!alive.current) return;
      if (operation && !retainsUnresolvedIntent(e, wasUnknown)) {
        try {
          if (settleIntent(sessionStorage, operation, "rejected", true))
            setIntent({ ...operation, state: "rejected" });
        } catch {
          setError("Не удалось сохранить состояние операции.");
          return;
        }
      }
      setError((e as Error).message || "Не удалось выполнить операцию.");
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return {
    intent,
    ready,
    busy,
    error,
    send,
    retry: () => intent && send(intent.request),
  };
}
