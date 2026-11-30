"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Send } from "lucide-react";
import { executeAction } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  prepareIntent,
  persistIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { messageIntentScope, readMessageIntent } from "./message-intent";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";

const targetFields = [
  "networkId",
  "mode",
  "clientId",
  "leadId",
  "branchId",
  "connectionId",
  "contactId",
  "threadId",
  "channelCode",
] as const;

export function MessageComposer({
  target,
  conversationChannel,
  layout,
  onSuccess,
}: {
  target: Record<string, unknown>;
  conversationChannel?: string;
  layout?: "docked";
  onSuccess: () => void;
}) {
  const { identity, networkId } = useWorkspace();
  const scope = useMemo(
    () => ({ userId: identity.userId, networkId, code: "WF-18" }),
    [identity.userId, networkId],
  );
  const storageScope = messageIntentScope(scope, target);
  const [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [intent, setIntent] = useState<Intent | null>(null),
    [error, setError] = useState("");
  const alive = useRef(true);
  const intentContext = JSON.stringify([
    scope,
    conversationChannel,
    targetFields.map((field) => target[field]),
  ]);
  const intentContextRef = useRef(intentContext);
  const contextGenerationRef = useRef(0);
  if (intentContextRef.current !== intentContext) {
    intentContextRef.current = intentContext;
    contextGenerationRef.current += 1;
  }
  useEffect(() => {
    alive.current = true;
    try {
      const saved = readMessageIntent(
        sessionStorage,
        scope,
        target,
        conversationChannel,
      );
      setIntent(saved);
      if (saved?.state === "rejected")
        setText(String(saved.request.text ?? ""));
    } catch (e) {
      setError((e as Error).message);
    }
    return () => {
      alive.current = false;
    };
  }, [scope, storageScope.code, conversationChannel]);
  const pending = intent?.state === "unknown";
  async function send() {
    if (busy) return;
    setBusy(true);
    setError("");
    const requestContext = intentContext;
    const requestGeneration = contextGenerationRef.current;
    const currentRequest = () =>
      alive.current &&
      intentContextRef.current === requestContext &&
      contextGenerationRef.current === requestGeneration;
    let wasUnknown = false;
    let current: Intent | undefined;
    try {
      const saved = readMessageIntent(
        sessionStorage,
        scope,
        target,
        conversationChannel,
      );
      wasUnknown = saved?.state === "unknown";
      const request =
        saved?.state === "unknown"
          ? saved.request
          : { ...target, networkId, mode: "message", text: text.trim() };
      current = prepareIntent(
        wasUnknown && saved ? saved : storageScope,
        request,
        saved,
      );
      persistIntent(sessionStorage, current);
      setIntent(current);
      await executeAction(
        "WF-18",
        current.request,
        current.key,
        current.userId,
      );
      if (!currentRequest()) return;
      if (!settleIntent(sessionStorage, current, "clear", true)) return;
      if (!currentRequest()) return;
      setIntent(null);
      setText("");
      onSuccess();
    } catch (e) {
      if (!currentRequest()) return;
      if (current && !retainsUnresolvedIntent(e, wasUnknown)) {
        const rejected = { ...current, state: "rejected" as const };
        try {
          if (!settleIntent(sessionStorage, current, "rejected", true)) return;
          if (currentRequest()) {
            setIntent(rejected);
            setText(String(current.request.text ?? ""));
          }
        } catch (storageError) {
          if (currentRequest()) setError((storageError as Error).message);
          return;
        }
      }
      if (currentRequest()) setError((e as Error).message);
    } finally {
      if (currentRequest()) setBusy(false);
    }
  }
  return (
    <form
      className={cn(
        "flex flex-col gap-2",
        layout === "docked" &&
          "[@media(max-height:850px)]:grid [@media(max-height:850px)]:grid-cols-[minmax(0,1fr)_auto] [&>[role=alert]]:col-span-full",
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {error ? (
        <Alert variant="destructive" aria-live="assertive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {pending ? (
        <Alert variant="default" aria-live="polite">
          <AlertDescription>
            Результат предыдущей отправки неизвестен. Проверьте её перед новым
            сообщением.
          </AlertDescription>
        </Alert>
      ) : null}
      <Textarea
        name="message"
        aria-label="Сообщение клиенту"
        placeholder="Сообщение клиенту…"
        value={pending ? String(intent?.request.text ?? "") : text}
        disabled={busy || pending}
        maxLength={10000}
        onChange={(e) => setText(e.target.value)}
        className={
          layout === "docked"
            ? "h-20 min-h-0 resize-none field-sizing-fixed [@media(max-height:850px)]:h-12"
            : "min-h-20 resize-y"
        }
      />
      <Button
        type="submit"
        disabled={busy || (!pending && !text.trim())}
        className={cn(
          "self-end",
          layout === "docked" &&
            "min-w-0 whitespace-normal [@media(max-height:850px)]:max-w-32",
        )}
      >
        <Send aria-hidden="true" />
        {busy
          ? "Отправка…"
          : pending
            ? "Проверить предыдущий запрос"
            : "Отправить"}
      </Button>
    </form>
  );
}
