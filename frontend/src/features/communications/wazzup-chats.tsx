"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { WazzupClientLinkDialog } from "./wazzup-client-link-dialog";
import {
  wazzupCreateEntityMessage,
  wazzupIframeOrigin,
  wazzupMessagePath,
  type WazzupChatAddress,
} from "./wazzup-entity-link";

export function WazzupChats({
  networkId,
  userId,
  leadId,
  className,
}: {
  networkId: string;
  userId: string;
  leadId?: string;
  className?: string;
}) {
  const workspace = useWorkspace();
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();
  const frame = useRef<HTMLIFrameElement>(null);
  const [choice, setChoice] = useState<{ scope: string; threadId: string }>();
  const scope = JSON.stringify([
    userId,
    networkId,
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
    leadId ?? "global",
  ]);
  const threadId = choice?.scope === scope ? choice.threadId : undefined;
  const context = `${scope}:${threadId ?? ""}:${attempt}`;
  const currentContext = useRef(context);
  currentContext.current = context;
  const [linkDialog, setLinkDialog] = useState<{
    context: string;
    address: WazzupChatAddress;
  }>();
  const currentDialog = useRef(linkDialog);
  currentDialog.current = linkDialog;
  const [state, setState] = useState<{
    context?: string;
    url?: string;
    error?: string;
    chats?: { threadId: string; label: string }[];
  }>({});
  useEffect(() => {
    const controller = new AbortController();
    setState({ context });
    void (async () => {
      try {
        const response = await fetch("/api/wazzup/iframe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            networkId,
            ...(leadId ? { leadId } : {}),
            ...(threadId ? { threadId } : {}),
          }),
          cache: "no-store",
          signal: controller.signal,
        });
        const result = await response.json();
        if (
          response.status === 409 &&
          result?.error?.code === "CHOOSE_CHAT" &&
          Array.isArray(result.chats)
        ) {
          if (!controller.signal.aborted)
            setState({ context, chats: result.chats });
          return;
        }
        if (
          !response.ok ||
          typeof result.url !== "string" ||
          !wazzupIframeOrigin(result.url)
        )
          throw new Error(
            result?.error?.message || "Не удалось открыть чаты Wazzup",
          );
        if (!controller.signal.aborted) setState({ context, url: result.url });
      } catch (error) {
        if (!controller.signal.aborted)
          setState({
            context,
            error:
              error instanceof Error
                ? error.message
                : "Не удалось открыть чаты Wazzup",
          });
      }
    })();
    return () => controller.abort();
  }, [networkId, userId, leadId, threadId, context]);

  const url = state.context === context ? state.url : undefined;
  useEffect(() => {
    if (!url) return;
    const frameOrigin = wazzupIframeOrigin(url);
    if (!frameOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (
        workspace.identity.userId !== userId ||
        workspace.networkId !== networkId ||
        currentDialog.current?.context === context
      )
        return;
      const frameScope = {
        frameWindow: frame.current?.contentWindow ?? null,
        frameOrigin,
        networkId,
        userId,
        context,
        currentContext: currentContext.current,
      };
      const path = wazzupMessagePath(event, frameScope);
      if (path) {
        router.push(path);
        return;
      }
      const address = wazzupCreateEntityMessage(event, frameScope);
      if (address) setLinkDialog({ context, address });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    url,
    networkId,
    userId,
    router,
    context,
    workspace.identity.userId,
    workspace.networkId,
  ]);

  if (state.context === context && state.chats)
    return (
      <Field>
        <FieldLabel htmlFor={`wazzup-thread-${leadId}`}>Чат сделки</FieldLabel>
        <NativeSelect
          id={`wazzup-thread-${leadId}`}
          value=""
          onChange={(event) =>
            setChoice({ scope, threadId: event.target.value })
          }
        >
          <NativeSelectOption value="" disabled>
            Выберите чат
          </NativeSelectOption>
          {state.chats.map((chat) => (
            <NativeSelectOption key={chat.threadId} value={chat.threadId}>
              {chat.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
    );
  if (state.context === context && state.error)
    return (
      <ErrorState
        error={state.error}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    );
  if (!url) return <LoadingState label="Открываем чаты…" />;
  return (
    <div className={cn("min-w-0 rounded-xl border overflow-hidden", className)}>
      <div className="flex justify-end border-b p-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Обновить чаты
        </Button>
      </div>
      <iframe
        ref={frame}
        key={context}
        title="Чаты Wazzup"
        src={url}
        className="block h-[min(76vh,900px)] min-h-[520px] w-full"
        allow="microphone *; clipboard-write *"
        referrerPolicy="no-referrer"
      />
      {linkDialog?.context === context ? (
        <WazzupClientLinkDialog
          key={JSON.stringify([
            context,
            linkDialog.address.channelId,
            linkDialog.address.chatId,
          ])}
          address={linkDialog.address}
          networkId={networkId}
          userId={userId}
          workspaceBranchId={workspace.branchId}
          scope={context}
          allowedActions={workspace.schema.permissions.actions}
          onClose={(linked) => {
            setLinkDialog(undefined);
            if (linked) setAttempt((value) => value + 1);
          }}
          onOpenClient={(clientId) => router.push(`/clients/${clientId}`)}
        />
      ) : null}
    </div>
  );
}
