"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import useSWRInfinite from "swr/infinite";
import { api, ApiError, fetcher } from "@/lib/api";
import { EmptyState } from "@/components/shared/async-state";
import { AmoInbox, AmoInboxState, type AmoSendState } from "./amo-inbox";
import type { AmoInboxFilters, AmoMessage, AmoThread } from "./amo-inbox-model";

type ThreadPage = { threads: AmoThread[]; nextBefore: string | null };
type MessagePage = { messages: AmoMessage[]; nextBefore: string | null };
type Pilot = { thread: AmoThread; messages: AmoMessage[] } | { thread: null };

const refresh = { refreshInterval: 5000 };

export function AmoLiveInbox({ networkId, userId, timeZone }: { networkId: string; userId: string; timeZone: string }) {
  const [filters, setFilters] = useState<AmoInboxFilters>({ query: "", channel: "all", status: "all" });
  const [selection, setSelection] = useState<string | null>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sends, setSends] = useState<Record<string, AmoSendState>>({});
  const activeRequests = useRef(new Set<string>());
  const uncertainKeys = useRef<Record<string, string>>({});
  const params = new URLSearchParams({ networkId, q: filters.query.slice(0,150), channel: filters.channel });
  const path = `/v1/amo-inbox?${params}`;
  const scoped = (path: string) => [path, userId] as const;
  const load = <T,>([path]: readonly unknown[]) => fetcher<T>(String(path));
  const list = useSWRInfinite<ThreadPage>((index, previous) => {
    if (index === 0) return scoped(path);
    return previous?.nextBefore ? scoped(`${path}&before=${previous.nextBefore}`) : null;
  }, load<ThreadPage>, refresh);
  const pilot = useSWR<Pilot>(scoped(`/v1/amo-pilot-receipt?networkId=${networkId}`), load<Pilot>);
  const candidates = list.data?.flatMap((page) => page.threads) ?? [];
  const pilotThread = pilot.data?.thread;
  if (pilotThread && ["all", "vk"].includes(filters.channel) &&
      (!filters.query || `${pilotThread.participant} ${pilotThread.lastMessage}`.toLowerCase().includes(filters.query.toLowerCase()))) {
    candidates.push(pilotThread);
  }
  const threads = [...new Map(candidates.map((thread) => [thread.id, thread])).values()];
  const visible = filters.status === "unread" ? [] : threads;
  const selected = selection === undefined ? visible[0]?.id ?? null : selection;
  const pilotSelected = selected === pilotThread?.id;
  const historyPath = selected && !pilotSelected ? `/v1/amo-inbox/${selected}?networkId=${networkId}` : null;
  const history = useSWRInfinite<MessagePage>((index, previous) => {
    if (!historyPath) return null;
    if (index === 0) return scoped(historyPath);
    return previous?.nextBefore ? scoped(`${historyPath}&before=${previous.nextBefore}`) : null;
  }, load<MessagePage>, refresh);
  const messages = pilotSelected && pilot.data?.thread
    ? pilot.data.messages
    : [...new Map((history.data ?? []).slice().reverse().flatMap((page) => page.messages)
        .filter((message) => message.threadId === selected).map((message) => [message.id, message])).values()];

  const previousSend = selected ? sends[selected] : undefined;
  const recovered = selected && previousSend?.status === "unknown" &&
    messages.some((message) => message.operationKey === uncertainKeys.current[selected]);
  const sendState: AmoSendState = recovered ? { status: "idle" } : previousSend ?? { status: "idle" };
  async function send() {
    const selectedThread = visible.find((item) => item.id === selected);
    if (!selectedThread?.canReply || selectedThread.replyPending || sendState.status === "unknown") return;
    const thread = selectedThread.id;
    if (!/^[a-f0-9]{64}$/.test(thread) || activeRequests.current.has(thread)) return;
    const draft = drafts[thread];
    const text = draft?.trim();
    if (!text || text.length > 1000) return;
    const requestKey = crypto.randomUUID();
    activeRequests.current.add(thread);
    setSends((previous) => ({ ...previous, [thread]: { status: "sending" } }));
    try {
      await api(`/v1/amo-inbox/${thread}/reply?networkId=${networkId}`, {
        method: "POST", body: JSON.stringify({ text, requestKey }),
      });
      void list.mutate((pages) => pages?.map((page) => {
        if (!page.threads.some((item) => item.id === thread)) return page;
        return {
          ...page,
          threads: page.threads.map((item) =>
            item.id === thread ? { ...item, canReply: false, replyPending: true } : item),
        };
      }));
      setDrafts((previous) => previous[thread] === draft ? { ...previous, [thread]: "" } : previous);
      setSends((previous) => ({ ...previous, [thread]: { status: "accepted" } }));
      void history.mutate();
    } catch (error) {
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500;
      if (!rejected) uncertainKeys.current[thread] = requestKey;
      setSends((previous) => ({ ...previous, [thread]: {
        status: rejected ? "failed" : "unknown",
        error: rejected ? error.message : "Проверьте статус ответа в истории переписки.",
      } }));
      if (rejected && error.code === "AMO_REPLY_PENDING") {
        void list.mutate();
        void history.mutate();
      }
    } finally {
      activeRequests.current.delete(thread);
    }
  }

  if (list.error instanceof ApiError && list.error.status === 403)
    return <EmptyState title="Раздел недоступен" />;
  if (list.error && !list.data) return <AmoInboxState state="error" onRetry={() => void list.mutate()} />;
  if (!list.data) return <AmoInboxState state="loading" />;

  return <AmoInbox
    scopeKey={networkId}
    threads={visible}
    selectedThreadId={selected}
    messages={messages}
    draft={selected ? drafts[selected] ?? "" : ""}
    sendState={sendState}
    timeZone={timeZone}
    onSelect={setSelection}
    onDraftChange={(text) => { if (selected) setDrafts((previous) => ({ ...previous, [selected]: text.slice(0,1000) })); }}
    onSend={() => void send()}
    filters={filters}
    onFiltersChange={(next) => { setSelection(undefined); setFilters(next); }}
    history={{
      loading: Boolean(historyPath && history.isLoading),
      hasOlder: Boolean(history.data?.at(-1)?.nextBefore),
      loadingOlder: history.isValidating && history.size > (history.data?.length ?? 0),
      error: history.error ? "Не удалось загрузить переписку" : undefined,
    }}
    onLoadOlder={() => { if (history.error) void history.mutate(); else void history.setSize(history.size + 1); }}
    onLoadMoreThreads={list.data?.at(-1)?.nextBefore ? () => void list.setSize(list.size + 1) : undefined}
    loadingThreads={list.isValidating && list.size > list.data.length}
  />;
}
