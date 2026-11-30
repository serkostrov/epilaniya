"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScrollerVisibility,
} from "@/components/ui/message-scroller";
import { AmoMessageItem } from "./amo-message";
import type { AmoMessage } from "./amo-inbox-model";
import { dateLabel } from "@/lib/format";

export type AmoHistoryState = {
  loading?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  error?: string;
};

/** The installed primitive anchors prepends and follows the live edge only
 * while the reader remains at the bottom. No custom scrollTop correction. */
function ReadPosition({ onRead }: { onRead?: (id: string) => void }) {
  const { visibleMessageIds } = useMessageScrollerVisibility();
  useEffect(() => {
    const ids = visibleMessageIds
      .filter((id) => /^\d+$/.test(id))
      .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    if (ids.length && document.visibilityState === "visible")
      onRead?.(ids.at(-1)!);
  }, [visibleMessageIds, onRead]);
  return null;
}

export function AmoHistory({
  messages,
  name,
  timeZone,
  historyFrom,
  state = {},
  onLoadOlder,
  onRead,
}: {
  messages: AmoMessage[];
  name: string;
  timeZone: string;
  historyFrom?: string;
  state?: AmoHistoryState;
  onLoadOlder?: () => void;
  onRead?: (id: string) => void;
}) {
  const requested = useRef(false);
  const priorFirst = useRef<string | undefined>(undefined);
  const first = messages[0]?.id;
  if (priorFirst.current !== first || !state.loadingOlder) {
    priorFirst.current = first;
    requested.current = false;
  }
  const loadOlder = () => {
    if (
      !onLoadOlder ||
      !state.hasOlder ||
      state.loadingOlder ||
      state.error ||
      requested.current
    )
      return;
    requested.current = true;
    onLoadOlder();
  };
  if (state.loading)
    return (
      <div
        role="status"
        aria-label="Загрузка переписки"
        className="flex flex-col gap-6 p-6"
      >
        <Skeleton className="h-20 w-3/4" />
        <Skeleton className="ml-auto h-20 w-3/4" />
      </div>
    );
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <ReadPosition onRead={onRead} />
      <MessageScroller role="region" aria-label={`Переписка: ${name}`}>
        <div className="flex h-9 shrink-0 items-center justify-center">
          {state.hasOlder || state.loadingOlder || state.error ? (
            <>
              <div
                className="flex h-9 items-center justify-center"
                aria-live="polite"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={state.loadingOlder}
                  onClick={() => {
                    requested.current = false;
                    onLoadOlder?.();
                  }}
                >
                  {state.loadingOlder
                    ? "Загружаем…"
                    : state.error
                      ? "Повторить загрузку"
                      : "Предыдущие сообщения"}
                </Button>
              </div>
            </>
          ) : historyFrom ? (
            <>
              <div className="flex justify-center">
                <Badge variant="outline">
                  История с {dateLabel(historyFrom, timeZone)}
                </Badge>
              </div>
            </>
          ) : null}
        </div>
        <MessageScrollerViewport
          preserveScrollOnPrepend
          onScroll={(event) => {
            if (event.currentTarget.scrollTop < 100) loadOlder();
          }}
          onWheel={(event) => {
            if (event.deltaY < 0 && event.currentTarget.scrollTop < 100)
              loadOlder();
          }}
        >
          <MessageScrollerContent className="p-4 sm:p-6">
            {messages.map((message) => (
              <MessageScrollerItem key={message.id} messageId={message.id}>
                <AmoMessageItem message={message} timeZone={timeZone} />
              </MessageScrollerItem>
            ))}
            {!messages.length ? (
              <MessageScrollerItem key="empty" messageId="empty">
                <p className="py-8 text-center">В диалоге пока нет сообщений</p>
              </MessageScrollerItem>
            ) : null}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton aria-label="К последнему сообщению" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
