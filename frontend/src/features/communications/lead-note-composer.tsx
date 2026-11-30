"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, StickyNote } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, executeAction } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { Draft } from "@/features/commands/schema-model";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";

const noteRequestKeys = new Set(["networkId", "mode", "leadId", "text"]);

export function validLeadNoteRequest(
  request: Draft,
  context: { networkId: string; leadId: string },
) {
  return (
    Object.keys(request).every((key) => noteRequestKeys.has(key)) &&
    request.networkId === context.networkId &&
    request.mode === "add_note" &&
    request.leadId === context.leadId &&
    typeof request.text === "string" &&
    Boolean(request.text.trim())
  );
}

export function LeadNoteComposer({
  leadId,
  onSuccess,
}: {
  leadId: string;
  onSuccess: () => void;
}) {
  const workspace = useWorkspace();
  const scope = useMemo<IntentScope>(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: `WF-03:lead-note:${leadId}`,
    }),
    [leadId, workspace.identity.userId, workspace.networkId],
  );
  const scopeSignature = `${scope.userId}:${scope.networkId}:${scope.code}`;
  const generationRef = useRef(0);
  const generationKeyRef = useRef(scopeSignature);
  if (generationKeyRef.current !== scopeSignature) {
    generationKeyRef.current = scopeSignature;
    generationRef.current += 1;
  }
  const scopeGeneration = generationRef.current;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const isCurrentScope = (
    expectedScope: IntentScope = scope,
    expectedGeneration = scopeGeneration,
  ) =>
    aliveRef.current &&
    generationRef.current === expectedGeneration &&
    scopeRef.current.userId === expectedScope.userId &&
    scopeRef.current.networkId === expectedScope.networkId &&
    scopeRef.current.code === expectedScope.code;
  const [starting] = useState(() => {
    let intent: Intent | null = null;
    let error = "";
    try {
      if (typeof window !== "undefined")
        intent = readIntent(sessionStorage, scope, (request) =>
          validLeadNoteRequest(request, {
            networkId: workspace.networkId,
            leadId,
          }),
        );
    } catch (failure) {
      error =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённое примечание";
    }
    return { intent, error };
  });
  const [text, setText] = useState("");
  const [intent, setIntent] = useState<Intent | null>(starting.intent);
  const [error, setError] = useState(starting.error);
  const [busy, setBusy] = useState(false);
  const [storageBroken, setStorageBroken] = useState(Boolean(starting.error));
  const previousScopeRef = useRef(scopeSignature);
  const scopeChanged = previousScopeRef.current !== scopeSignature;
  const canWrite = workspace.schema.permissions.actions.includes("WF-03");
  const unknown = intent?.state === "unknown" || storageBroken;

  useEffect(() => {
    if (previousScopeRef.current === scopeSignature) return;
    previousScopeRef.current = scopeSignature;
    let nextIntent: Intent | null = null;
    let nextError = "";
    try {
      if (typeof window !== "undefined")
        nextIntent = readIntent(sessionStorage, scope, (request) =>
          validLeadNoteRequest(request, {
            networkId: workspace.networkId,
            leadId,
          }),
        );
    } catch (failure) {
      nextError =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённое примечание";
    }
    setIntent(nextIntent);
    setError(nextError);
    setStorageBroken(Boolean(nextError));
    setText("");
    setBusy(false);
  }, [leadId, scope, scopeSignature, workspace.networkId]);

  async function submit(request: Draft) {
    if (busy || storageBroken || !canWrite) return;
    const requestScope = scope;
    const requestGeneration = scopeGeneration;
    setBusy(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | null = null;
    let persisted = false;
    try {
      operation = prepareIntent(requestScope, request, intent);
      persistIntent(sessionStorage, operation);
      persisted = true;
      setIntent(operation);
      const outcome = await executeAction(
        "WF-03",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (outcome?.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил добавление примечания. Повторите сохранённый запрос.",
        );
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      try {
        if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      } catch {
        toast.warning(
          "Примечание добавлено. Старый запрос остался в браузере; его повтор безопасен.",
        );
      }
      setIntent(null);
      setText("");
      toast.success("Примечание добавлено");
      onSuccess();
    } catch (failure) {
      if (!isCurrentScope(requestScope, requestGeneration)) return;
      if (!persisted) {
        setStorageBroken(true);
        setError(
          "Браузер не смог сохранить примечание для безопасного повтора.",
        );
      } else {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось добавить примечание",
        );
        if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
          const rejected: Intent = { ...operation, state: "rejected" };
          try {
            if (!settleIntent(sessionStorage, operation, "rejected", true))
              return;
            setIntent(rejected);
          } catch {
            setError(
              "Сервер отклонил примечание, а браузер не смог обновить сохранённый запрос.",
            );
          }
        }
      }
    } finally {
      if (isCurrentScope(requestScope, requestGeneration)) setBusy(false);
    }
  }

  function prepare() {
    if (!canWrite || busy || storageBroken) return;
    if (intent?.state === "unknown") {
      void submit(intent.request);
      return;
    }
    const request: Draft = {
      networkId: workspace.networkId,
      mode: "add_note",
      leadId,
      text: text.trim(),
    };
    if (
      !validLeadNoteRequest(request, { networkId: workspace.networkId, leadId })
    ) {
      setError("Введите текст примечания");
      return;
    }
    void submit(request);
  }

  function forgetIntent() {
    try {
      clearIntent(sessionStorage, scope);
      setIntent(null);
      setStorageBroken(false);
      setError("");
    } catch {
      setError("Браузер не смог удалить сохранённое примечание");
    }
  }

  if (!canWrite)
    return (
      <Alert>
        <StickyNote aria-hidden="true" />
        <AlertTitle>Примечания недоступны</AlertTitle>
        <AlertDescription>
          У вашей роли нет права добавлять примечания.
        </AlertDescription>
      </Alert>
    );
  return (
    <form
      className="flex min-w-0 flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        prepare();
      }}
    >
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Примечание не добавлено</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {unknown ? (
        <Alert>
          <AlertTitle>Результат сохранённого запроса неизвестен</AlertTitle>
          <AlertDescription>
            Форма заблокирована. Повтор отправит тот же запрос с прежним ключом.
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy || storageBroken}
                onClick={() => intent && void submit(intent.request)}
              >
                Повторить запрос
              </Button>
              <Button type="button" variant="ghost" onClick={forgetIntent}>
                Проверил результат — забыть запрос
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      <Textarea
        aria-label="Текст внутреннего примечания"
        placeholder="Добавить внутреннее примечание…"
        value={text}
        disabled={busy || unknown || scopeChanged}
        maxLength={10000}
        onChange={(event) => {
          setText(event.target.value);
          setError("");
        }}
        className="min-h-20 resize-y"
      />
      <Button
        type="submit"
        className="self-end"
        disabled={busy || unknown || scopeChanged || !text.trim()}
      >
        {busy ? (
          <LoaderCircle className="animate-spin" data-icon="inline-start" />
        ) : null}
        {busy ? "Добавляем…" : "Добавить примечание"}
      </Button>
    </form>
  );
}
